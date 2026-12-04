'use strict';

const express = require('express');
const { db } = require('../db');
const { requireAuth, requireAdmin } = require('../auth');
const { now, DateTime, attendanceToday, inclusiveDays, ZONE } = require('../time');
const { day: validDay } = require('../requestValidation');
const { calendarFrom, scheduledDays, payOverridesInRange } = require('../leaveCalculation');
const { employmentStatus } = require('../employment');
const { syncBalance } = require('../leavePolicy');
const { summarize } = require('../compute');
const { changeAttendance, attendanceError } = require('../attendanceValidation');
const { queueAttendanceAlert } = require('../attendanceSlack');

const {
  settings,
  daySettings,
  snapshot,
  currentSession,
  liveForDay,
  wallTime,
  withTimes,
  shiftInstant,
} = require('../attendanceSession');
const router = express.Router();

const insertEvent = db.prepare(`INSERT INTO events (user_id, type, ts, day, note, device) VALUES (?, ?, ?, ?, ?, ?)`);
const insertBreak = db.prepare('INSERT INTO event_break_details (event_id, break_type, break_reason) VALUES (?, ?, ?)');
const removeBreak = db.prepare('DELETE FROM event_break_details WHERE event_id = ?');
const breakTypes = new Set(['REGULAR', 'OTHER', 'COMPANY_APPROVED']);

// Classify the punching device from the browser's User-Agent header.
// Phones/tablets send "Mobi"/"Android"/"iPhone"/"iPad"; everything else is a PC.
function deviceFrom(req) {
  const ua = String(req.get('user-agent') || '');
  if (!ua) return '';
  return /Mobi|Android|iPhone|iPad|iPod/i.test(ua) ? 'MOBILE' : 'PC';
}
const eventsForUserDay = db.prepare(
  `SELECT events.*, break_type, break_reason FROM events LEFT JOIN event_break_details ON event_id = events.id
   WHERE user_id = ? AND day = ? ORDER BY ts ASC, id ASC`,
);
const eventsForUserBetween = db.prepare(
  `SELECT events.*, break_type, break_reason FROM events LEFT JOIN event_break_details ON event_id = events.id
   WHERE user_id = ? AND day >= ? AND day <= ? ORDER BY ts ASC, id ASC`,
);
const getLateNormalOverride = db.prepare(
  `SELECT ignore_late, full_day FROM attendance_day_overrides WHERE user_id = ? AND day = ?`,
);
const leaveOnDay = db.prepare(
  `SELECT id, start_date, end_date, kind, admin_note, pay_overrides_json FROM leaves
   WHERE user_id=? AND status IN ('PENDING','APPROVED') AND start_date<=? AND end_date>=?
   AND (kind<>'HALF' OR start_date=?) ORDER BY id`,
);
const approvedShortDay = db.prepare(
  "SELECT 1 FROM short_day_requests WHERE user_id=? AND status='APPROVED' AND date=? LIMIT 1",
);
const { setLateNormalOverride, markFullDay, resolveLateExplanation } = require('../lateExplanations');

// GET the current attendance-day status for the signed-in user. "day" here is
// the shift day (cutover-adjusted), so an overnight shift stays one day.
router.get('/status', requireAuth, (req, res) => {
  res.json(currentSession(req.user));
});

// POST a punch action: { type: IN | OUT | BREAK_START | BREAK_END }
router.post('/punch', requireAuth, (req, res) => {
  const type = String(req.body.type || '').toUpperCase();
  const note = String(req.body.note || '').slice(0, 200);
  if (!['IN', 'OUT', 'BREAK_START', 'BREAK_END'].includes(type)) {
    return res.status(400).json({ error: 'Invalid punch type' });
  }
  const breakType = type === 'BREAK_START' ? (req.body.break_type ?? 'REGULAR') : null;
  const breakReason =
    breakType === 'OTHER' && typeof req.body.break_reason === 'string' ? req.body.break_reason.trim() : null;
  if (type === 'BREAK_START' && !breakTypes.has(breakType)) {
    return res.status(400).json({ error: 'Choose a valid break type.' });
  }
  if (breakType === 'OTHER' && (!breakReason || breakReason.length > 200)) {
    return res.status(400).json({ error: 'Enter a reason of up to 200 characters for Other break.' });
  }
  try {
    const result = db
      .transaction(() => {
        const ts = now().toMillis(); // server UTC instant; never trust a browser clock
        const session = currentSession(req.user, ts);
        if (!session.allowed.includes(type))
          throw Object.assign(new Error(`Cannot ${type} while ${session.state}`), {
            status: 409,
            attendanceValidation: true,
          });
        if (session.lastPunchTs != null && ts <= session.lastPunchTs)
          throw Object.assign(new Error('Punch time must follow the last recorded punch.'), {
            status: 409,
            attendanceValidation: true,
          });
        const day = type === 'IN' ? attendanceToday(settings(req.user)) : session.day;
        snapshot(req.user, day);
        const event = changeAttendance(req.user.id, [day], () =>
          insertEvent.run(req.user.id, type, ts, day, note, deviceFrom(req)),
        );
        if (breakType) insertBreak.run(event.lastInsertRowid, breakType, breakReason);
        queueAttendanceAlert(db, event.lastInsertRowid, req.user.name, type, ts);
        return currentSession(req.user, ts);
      })
      .immediate();
    res.json(result);
  } catch (e) {
    return attendanceError(e, res);
  }
});

// GET my timesheet for a range of attendance days (defaults to last 14).
router.get('/timesheet', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const end = String(req.query.end || attendanceToday(settings(req.user)));
  const start = String(req.query.start || DateTime.fromISO(end).minus({ days: 13 }).toISODate());
  const rows = eventsForUserBetween.all(req.user.id, start, end);
  const byDay = {};
  for (const e of rows) (byDay[e.day] = byDay[e.day] || []).push(e);
  // The in-progress day gets a live tail; finished days stop at their last punch.
  const days = Object.keys(byDay)
    .sort()
    .map((day) => ({
      day,
      ...daySettings(req.user, day),
      ...summarize(byDay[day], liveForDay(req.user, day)),
      breaks: byDay[day]
        .filter((event) => event.type === 'BREAK_START' && event.break_type)
        .map(({ ts, break_type, break_reason }) => ({ ts, break_type, break_reason })),
    }));
  res.json({ start, end, days });
});

// ADMIN: who is in today, with live state. For people who have not clocked
// in, it also says whether they are expected today (workday, employed, not on
// leave), when their shift starts, and whether they are now late.
const activeUsers = db.prepare(`SELECT * FROM users WHERE active = 1 ORDER BY name`);
const approvedLeaveOn = db.prepare(
  "SELECT kind FROM leaves WHERE user_id=? AND status='APPROVED' AND start_date<=? AND end_date>=? ORDER BY kind='FULL' DESC LIMIT 1",
);
const SHIFT_GRACE_MIN = Math.max(0, Number(process.env.SHIFT_GRACE_MIN ?? 15));

router.get('/today', requireAdmin, (req, res) => {
  const day = attendanceToday(); // current shift day, not calendar day
  const calendar = calendarFrom(db);
  const nowTs = now().toMillis();
  const people = activeUsers.all().map((u) => {
    const session = currentSession(u);
    const shiftStartTs = shiftInstant(session.day, session);
    const leave = approvedLeaveOn.get(u.id, session.day, session.day)?.kind || null;
    const scheduled = scheduledDays(session.day, calendar);
    const employed = employmentStatus(u, session.day) !== 'NOT_EMPLOYED';
    const events = session.events;
    const s = session;
    const fullDay = Boolean(scheduled && employed && !leave && getLateNormalOverride.get(u.id, session.day)?.full_day);
    // Device of the most recent punch that recorded one (their latest session).
    const lastWithDevice = [...events].reverse().find((e) => e.device);
    return {
      id: u.id,
      name: u.name,
      department: u.department,
      title: u.title,
      day: session.day,
      timezone: session.timezone,
      needsReview: session.needsReview,
      state: events.length ? s.state : 'OFF',
      attendanceError: s.error || null,
      workedMinutes: s.workedMinutes,
      breakMinutes: s.breakMinutes,
      firstIn: s.firstIn,
      lastOut: s.lastOut,
      device: lastWithDevice ? lastWithDevice.device : '',
      role: u.role,
      shiftStart: session.shift_start,
      shiftStartTs,
      leave,
      fullDay,
      scheduled,
      employed,
      late: Boolean(
        !events.length &&
          u.role === 'EMPLOYEE' &&
          employed &&
          scheduled > 0 &&
          !leave &&
          !fullDay &&
          shiftStartTs &&
          nowTs > shiftStartTs + SHIFT_GRACE_MIN * 60000,
      ),
    };
  });
  res.json({ day, people, graceMinutes: SHIFT_GRACE_MIN, officeZone: ZONE });
});

// ===================================================================
//  ADMIN attendance correction — fix mistakes in an employee's punches
// ===================================================================
const EVENT_TYPES = ['IN', 'OUT', 'BREAK_START', 'BREAK_END'];
const getEvent = db.prepare(`SELECT * FROM events WHERE id = ?`);
const updateEvent = db.prepare(`UPDATE events SET type = ?, ts = ?, day = ?, note = ? WHERE id = ?`);
const deleteEvent = db.prepare(`DELETE FROM events WHERE id = ?`);
const getUserName = db.prepare(
  `SELECT id, name, role, active, join_date, exit_date, shift_start, attendance_timezone, attendance_cutover FROM users WHERE id = ?`,
);

function fullDayAllowed(user, day, summary) {
  const employment = employmentStatus(user, day);
  return (
    user.role === 'EMPLOYEE' &&
    employment !== 'NOT_EMPLOYED' &&
    (!employment || summary.firstIn != null) &&
    day <= attendanceToday(daySettings(user, day)) &&
    Boolean(scheduledDays(day, calendarFrom(db))) &&
    summary.valid !== false
  );
}

// GET one employee's punches for a day (admin view for editing).
router.get('/admin/day', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = getUserName.get(Number(req.query.user_id));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  const day = String(req.query.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'Valid day (yyyy-mm-dd) required' });
  const events = eventsForUserDay.all(user.id, day);
  const summary = summarize(events, liveForDay(user, day));
  const override = getLateNormalOverride.get(user.id, day);
  const coveringLeave = leaveOnDay.all(user.id, day, day, day).length > 0;
  res.json({
    user,
    day,
    ...daySettings(user, day),
    events: withTimes(events, daySettings(user, day)),
    lateNormal: override?.ignore_late === 1,
    fullDay: override?.full_day === 1,
    coveringLeave,
    canMarkFullDay: fullDayAllowed(user, day, summary) && !approvedShortDay.get(user.id, day),
    ...summary,
  });
});

// ADMIN: mark a day's late clock-in as normal for punctuality, or restore the
// automatic late calculation. This never changes the recorded punch times.
router.post('/admin/late-normal', requireAdmin, (req, res) => {
  const user = getUserName.get(Number(req.body.user_id));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  const day = String(req.body.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'Valid day required' });
  if (typeof req.body.normal !== 'boolean') return res.status(400).json({ error: 'normal must be true or false' });
  db.transaction(() => {
    setLateNormalOverride.run(user.id, day, req.body.normal ? 1 : 0, req.user.id, now().toMillis());
    if (req.body.normal) resolveLateExplanation(user.id, day, req.user.id, 'NORMAL');
  }).immediate();
  res.json({ user_id: user.id, day, lateNormal: req.body.normal });
});

const continueLeave = db.prepare(
  `INSERT INTO leaves (user_id, start_date, end_date, kind, category, reason, status, days, decided_by,
    decided_ts, admin_note, created_ts, emergency_type, pay_overrides_json)
   SELECT user_id, ?, ?, kind, category, reason, status, ?, decided_by, decided_ts, ?, created_ts, emergency_type, ?
   FROM leaves WHERE id=?`,
);
const cancelLeave = db.prepare("UPDATE leaves SET status='CANCELLED', admin_note=? WHERE id=?");

function removeLeaveDate(leave, day, actor) {
  const date = DateTime.fromISO(day, { zone: ZONE });
  const note = `Marked present by ${actor} for ${day}.`;
  const remaining = [];
  if (leave.kind === 'FULL') {
    if (leave.start_date < day) remaining.push([leave.start_date, date.minus({ days: 1 }).toISODate()]);
    if (day < leave.end_date) remaining.push([date.plus({ days: 1 }).toISODate(), leave.end_date]);
  }
  const replacements = remaining.map(
    ([start, end]) =>
      continueLeave.run(
        start,
        end,
        inclusiveDays(start, end),
        [leave.admin_note, `Remaining dates from leave #${leave.id}.`].filter(Boolean).join(' '),
        payOverridesInRange(leave, { start_date: start, end_date: end, kind: leave.kind }),
        leave.id,
      ).lastInsertRowid,
  );
  const history = replacements.length
    ? `Remaining dates recorded as ${replacements.map((id) => '#' + id).join(', ')}.`
    : '';
  cancelLeave.run([leave.admin_note, note, history].filter(Boolean).join(' '), leave.id);
}

router.post('/admin/full-day', requireAdmin, (req, res) => {
  const { day } = req.body;
  if (!validDay(day)) return res.status(400).json({ error: 'Choose a valid date.' });
  const result = db
    .transaction(() => {
      const user = db.prepare("SELECT * FROM users WHERE id=? AND role='EMPLOYEE'").get(Number(req.body.user_id));
      if (!user) return { status: 404, error: 'Employee not found.' };
      const summary = summarize(eventsForUserDay.all(user.id, day), null);
      if (!fullDayAllowed(user, day, summary)) {
        return {
          status: 409,
          error:
            'Choose a current or past scheduled workday within employment dates. Resolve any invalid punches first.',
        };
      }
      if (approvedShortDay.get(user.id, day))
        return { status: 409, error: 'An approved Short Day already covers this date.' };
      const leaves = leaveOnDay.all(user.id, day, day, day);
      if (leaves.length && req.body.replace_leave !== true) {
        return {
          status: 409,
          error: 'Leave covers this date. Reopen this date and confirm the change to full-day attendance.',
        };
      }
      if (getLateNormalOverride.get(user.id, day)?.full_day && !leaves.length) return { status: 200, ok: true };
      for (const leave of leaves) removeLeaveDate(leave, day, req.user.name);
      markFullDay(user.id, day, req.user.id);
      if (leaves.length) syncBalance(user.id);
      return { status: 200, ok: true };
    })
    .immediate();
  res.status(result.status).json(result.error ? { error: result.error } : { ok: true });
});

// ADMIN: add a punch for an employee.
router.post('/admin/event', requireAdmin, (req, res) => {
  const user = getUserName.get(Number(req.body.user_id));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  const day = String(req.body.day || '');
  const type = String(req.body.type || '').toUpperCase();
  const time = String(req.body.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'Valid day required' });
  if (!EVENT_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid punch type' });
  const ts = wallTime(day, time, daySettings(user, day), req.body.event_date);
  if (ts === null) return res.status(400).json({ error: 'Valid time (HH:mm) required' });
  try {
    changeAttendance(user.id, [day], () => {
      snapshot(user, day);
      return insertEvent.run(user.id, type, ts, day, `edited by ${req.user.name}`, '');
    });
  } catch (e) {
    return attendanceError(e, res);
  }
  const events = eventsForUserDay.all(user.id, day);
  res.json({
    user,
    day,
    ...daySettings(user, day),
    events: withTimes(events, daySettings(user, day)),
    ...summarize(events, liveForDay(user, day)),
  });
});

// ADMIN: edit a punch's type/time.
router.put('/admin/event/:id', require('../requestValidation').validateParams, requireAdmin, (req, res) => {
  const ev = getEvent.get(Number(req.params.id));
  if (!ev) return res.status(404).json({ error: 'Punch not found' });
  const type = req.body.type ? String(req.body.type).toUpperCase() : ev.type;
  if (!EVENT_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid punch type' });
  const user = getUserName.get(ev.user_id);
  const ts = req.body.time
    ? wallTime(
        ev.day,
        String(req.body.time),
        daySettings(user, ev.day),
        req.body.event_date || DateTime.fromMillis(ev.ts, { zone: daySettings(user, ev.day).timezone }).toISODate(),
      )
    : ev.ts;
  if (ts === null) return res.status(400).json({ error: 'Valid time (HH:mm) required' });
  const day = ev.day;
  try {
    changeAttendance(ev.user_id, [day], () => {
      snapshot(user, day);
      updateEvent.run(type, ts, day, `edited by ${req.user.name}`, ev.id);
      if (ev.type === 'BREAK_START' && type !== ev.type) removeBreak.run(ev.id);
    });
  } catch (e) {
    return attendanceError(e, res);
  }
  const events = eventsForUserDay.all(ev.user_id, day);
  res.json({ day, events: withTimes(events, daySettings(user, day)), ...summarize(events, liveForDay(user, day)) });
});

// ADMIN: delete a punch.
router.delete('/admin/event/:id', require('../requestValidation').validateParams, requireAdmin, (req, res) => {
  const ev = getEvent.get(Number(req.params.id));
  if (!ev) return res.status(404).json({ error: 'Punch not found' });
  try {
    changeAttendance(ev.user_id, [ev.day], () => {
      snapshot(getUserName.get(ev.user_id), ev.day);
      return deleteEvent.run(ev.id);
    });
  } catch (e) {
    return attendanceError(e, res);
  }
  const user = getUserName.get(ev.user_id);
  const day = ev.day;
  const events = eventsForUserDay.all(ev.user_id, ev.day);
  res.json({
    day: ev.day,
    events: withTimes(events, daySettings(user, day)),
    ...summarize(events, liveForDay(user, day)),
  });
});

module.exports = router;
