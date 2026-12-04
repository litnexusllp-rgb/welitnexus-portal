'use strict';

// Admin attendance reports:
//   GET /api/reports/attendance?user_id=&start=&end=  -> one person, day by day
//   GET /api/reports/register?month=yyyy-mm           -> whole team, grid
// Each day is classified PRESENT / LEAVE / HALF / HOLIDAY / WEEKEND / ABSENT,
// merging clock punches with approved leaves and published holidays.

const express = require('express');
const { db } = require('../db');
const { requireAdmin, requireAuth, hasAdminAccess } = require('../auth');
const { now, attendanceToday, DateTime, ZONE } = require('../time');
const { summarize } = require('../compute');
const { halfHolidayStatus, addAttendanceTotals } = require('../holidayAttendance');
const { day: validDay } = require('../requestValidation');
const { notifyAdmins } = require('../notify');
const { approveLateExplanation, fullDaysBetween } = require('../lateExplanations');
const { employmentStatus, overlapsEmployment } = require('../employment');
const { calculationFor } = require('../leavePolicy');

const { settings, daySettings, liveForDay, shiftInstant } = require('../attendanceSession');
const router = express.Router();

// Punctuality thresholds (mirror the KPI page): a clock-in counts as late past
// the employee's own shift start + grace; a present day under FULL_DAY_MIN
// worked minutes is flagged "short".
const SHIFT_START_HOUR = Math.min(23, Math.max(0, Number(process.env.SHIFT_START_HOUR ?? 16)));
const SHIFT_GRACE_MIN = Math.max(0, Number(process.env.SHIFT_GRACE_MIN ?? 15));
const FULL_DAY_MIN = Math.max(60, Number(process.env.FULL_DAY_MINUTES ?? 480)); // 8h default
function shiftStartOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  return m ? { h: Number(m[1]), m: Number(m[2]) } : { h: SHIFT_START_HOUR, m: 0 };
}
const fmtShift = (s) => (s.h < 10 ? '0' : '') + s.h + ':' + (s.m < 10 ? '0' : '') + s.m;

const getUser = db.prepare(
  `SELECT id, name, department, title, shift_start, attendance_timezone, attendance_cutover, active, join_date, exit_date FROM users WHERE id = ?`,
);
const reportUsers = db.prepare(
  `SELECT id, name, department, title, shift_start, attendance_timezone, attendance_cutover, active, join_date, exit_date FROM users ORDER BY name COLLATE NOCASE`,
);
const eventsForUserBetween = db.prepare(
  `SELECT type, ts, day FROM events WHERE user_id = ? AND day >= ? AND day <= ? ORDER BY ts, id`,
);
const allEventsBetween = db.prepare(
  `SELECT user_id, type, ts, day FROM events WHERE day >= ? AND day <= ? ORDER BY user_id, ts, id`,
);
const approvedLeavesOverlapping = db.prepare(
  `SELECT id, user_id, start_date, end_date, kind FROM leaves
   WHERE status = 'APPROVED' AND start_date <= ? AND end_date >= ?`,
);
const holidaysBetween = db.prepare(`SELECT date, name, duration FROM holidays WHERE date >= ? AND date <= ?`);
const workingDaysBetween = db.prepare(`SELECT id, date FROM working_days WHERE date >= ? AND date <= ?`);
const lateNormalOverridesBetween = db.prepare(
  `SELECT day, full_day FROM attendance_day_overrides WHERE user_id = ? AND ignore_late = 1 AND day >= ? AND day <= ?`,
);

function eachDay(start, end) {
  const out = [];
  let d = DateTime.fromISO(start, { zone: ZONE });
  const last = DateTime.fromISO(end, { zone: ZONE });
  while (d <= last) {
    out.push(d.toFormat('yyyy-LL-dd'));
    d = d.plus({ days: 1 });
  }
  return out;
}

// Decide a single day's status given precomputed context.
function classify(day, summary, leaveKind, isHoliday, isFuture, isWorkingOverride, user, markedPresent) {
  const employment = employmentStatus(user, day);
  if (employment === 'NOT_EMPLOYED') return employment;
  if (summary?.valid === false) return 'INVALID';
  // Existing punches/approved leave remain visible, but never infer absence
  // from an unknown employment interval.
  if (employment && !summary?.firstIn && !leaveKind) return employment;
  const weekday = DateTime.fromISO(day, { zone: ZONE }).weekday; // 1=Mon..7=Sun
  const scheduled = (!isHoliday || isHoliday.duration === 'HALF') && (weekday < 6 || isWorkingOverride);
  const clockedIn = summary?.firstIn != null || (markedPresent && scheduled && !leaveKind);
  if (isFuture) return 'FUTURE';
  if (isHoliday && isHoliday.duration === 'HALF')
    return halfHolidayStatus({ clockedIn, leaveKind, weekend: weekday >= 6 && !isWorkingOverride });
  // A half day is worked AND partly off, so it must win over plain PRESENT —
  // otherwise clocking in (which they always do) would hide it.
  if (leaveKind === 'HALF') return 'HALF';
  if (clockedIn) return 'PRESENT'; // presence counts even on a holiday/weekend
  if (leaveKind === 'FULL') return 'LEAVE';
  if (isHoliday) return 'HOLIDAY';
  if (weekday >= 6 && !isWorkingOverride) return 'WEEKEND'; // a marked working weekend (1st Sat) falls through to ABSENT
  return 'ABSENT';
}

// ---- Per-employee, day-by-day ----
// Build one employee's day-by-day attendance for a range. Shared by the admin
// report and the employee's own calendar (which passes their own id).
function buildAttendanceReport(user, req) {
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.end))
    ? String(req.query.end)
    : attendanceToday(settings(user));
  const start = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.start))
    ? String(req.query.start)
    : DateTime.fromISO(end, { zone: ZONE }).startOf('month').toFormat('yyyy-LL-dd');
  if (start > end) return { error: 'Start must be before end' };

  const shift = shiftStartOf(user.shift_start); // this employee's own expected clock-in
  const byDay = {};
  for (const e of eventsForUserBetween.all(user.id, start, end)) (byDay[e.day] = byDay[e.day] || []).push(e);
  const holidaySet = {};
  for (const h of holidaysBetween.all(start, end)) holidaySet[h.date] = h;
  const workingSet = {};
  for (const w of workingDaysBetween.all(start, end)) workingSet[w.date] = true;
  const leaveByDay = {};
  const leavePayByDay = new Map();
  const { leaves, ledger } = calculationFor(user.id);
  for (const l of leaves) {
    if (l.status !== 'APPROVED' || l.source === 'SHORT_DAY' || l.start_date > end || l.end_date < start) continue;
    for (const d of eachDay(l.start_date < start ? start : l.start_date, l.end_date > end ? end : l.end_date)) {
      leaveByDay[d] = l;
    }
    for (const line of ledger.get(l).date_lines) {
      if (line.date >= start && line.date <= end) leavePayByDay.set(line.date, line);
    }
  }
  const lateNormalDays = new Map(lateNormalOverridesBetween.all(user.id, start, end).map((row) => [row.day, row]));
  const shortDays = db
    .prepare(
      `SELECT date, SUM(minutes) AS minutes FROM short_day_requests
    WHERE user_id=? AND status='APPROVED' AND date BETWEEN ? AND ? GROUP BY date`,
    )
    .all(user.id, start, end);
  const shortMinutesByDay = new Map(shortDays.map((row) => [row.date, row.minutes]));
  const explanations = db
    .prepare(
      `SELECT id, day, reason, minutes_late, status, resolution FROM late_explanations
    WHERE user_id=? AND day BETWEEN ? AND ?`,
    )
    .all(user.id, start, end);
  const explanationByDay = new Map(explanations.map((row) => [row.day, row]));

  const totals = { present: 0, leave: 0, absent: 0, holiday: 0, weekend: 0, workedMinutes: 0 };
  const rows = eachDay(start, end).map((day) => {
    const c = daySettings(user, day);
    const localToday = attendanceToday(c);
    const s = byDay[day] ? summarize(byDay[day], liveForDay(user, day)) : null;
    const leave = leaveByDay[day];
    const markedPresent = lateNormalDays.get(day)?.full_day === 1;
    const status = classify(
      day,
      s,
      leave?.kind,
      holidaySet[day],
      day > localToday,
      !!workingSet[day],
      user,
      markedPresent,
    );
    const excluded = status === 'NOT_EMPLOYED' || status === 'INVALID' || status === 'EMPLOYMENT_UNKNOWN';
    addAttendanceTotals(totals, status, !excluded && s ? s.workedMinutes : 0);
    const halfHoliday = holidaySet[day]?.duration === 'HALF';
    // Punctuality / short-day flags for the calendar view. An approved half day
    // is exempt — coming in later (or leaving early) is the point of it.
    let late = false;
    let minutesLate = 0;
    const expectedStart = shiftInstant(day, c);
    const configWarning =
      expectedStart === null && s?.firstIn
        ? 'Scheduled start falls in a daylight-saving transition; review punctuality.'
        : null;
    const lateOverride = lateNormalDays.has(day);
    if (!lateOverride && !excluded && s && s.firstIn != null && !leave && !halfHoliday && expectedStart !== null) {
      const cutoff = expectedStart + SHIFT_GRACE_MIN * 60000;
      if (s.firstIn > cutoff) {
        late = true;
        minutesLate = Math.round((s.firstIn - cutoff) / 60000);
      }
    }
    // Forgot to clock out: a finished day that still ends IN or on BREAK. The
    // recorded hours are incomplete, so flag that rather than calling it short.
    const noClockOut = !!(
      !excluded &&
      s &&
      s.firstIn != null &&
      liveForDay(user, day) === null &&
      day < localToday &&
      s.state !== 'OUT'
    );
    const approvedShortDay = shortMinutesByDay.has(day);
    const fullDayOverride =
      markedPresent && !leave && !approvedShortDay && ['PRESENT', 'HALF_HOLIDAY_PRESENT'].includes(status);
    const short =
      !fullDayOverride &&
      !noClockOut &&
      ['PRESENT', 'HALF_HOLIDAY_PRESENT'].includes(status) &&
      s &&
      s.state === 'OUT' &&
      day < localToday &&
      s.workedMinutes < FULL_DAY_MIN * (halfHoliday ? 0.5 : 1);
    return {
      day,
      timezone: c.timezone,
      shiftStart: c.shift_start,
      weekday: DateTime.fromISO(day, { zone: ZONE }).toFormat('ccc'),
      status,
      leaveKind: leave?.kind || null,
      leavePay: leavePayByDay.get(day) || null,
      ...(hasAdminAccess(req) && leave
        ? { approvedLeave: { id: leave.id, start: leave.start_date, end: leave.end_date } }
        : {}),
      approvedShortDay,
      approvedShortMinutes: shortMinutesByDay.get(day) || 0,
      attendanceError: s?.error || null,
      configWarning,
      employmentWarning: employmentStatus(user, day) === 'EMPLOYMENT_UNKNOWN' ? 'Employment dates need review.' : null,
      holidayName: holidaySet[day]?.name || '',
      holidayDuration: holidaySet[day]?.duration || null,
      firstIn: !excluded && s ? s.firstIn : null,
      lastOut: !excluded && s ? s.lastOut : null,
      workedMinutes: status === 'INVALID' ? null : !excluded && s ? s.workedMinutes : 0,
      breakMinutes: status === 'INVALID' ? null : !excluded && s ? s.breakMinutes : 0,
      late,
      minutesLate,
      lateOverride,
      fullDayOverride,
      lateExplanation: explanationByDay.get(day) || null,
      short,
      noClockOut,
    };
  });
  return {
    user,
    today: attendanceToday(settings(user)),
    timezone: settings(user).timezone,
    start,
    end,
    rows,
    totals,
    needsReview: rows.some((r) => r.attendanceError || r.employmentWarning || r.configWarning || r.noClockOut),
    shiftStart: fmtShift(shift),
    graceMin: SHIFT_GRACE_MIN,
    fullDayMinutes: FULL_DAY_MIN,
  };
}

// Employees can only read their own outstanding prompts. Admin history is
// separate from the submitted-explanation approval queue.
router.get('/late-explanations/requests', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ requests: require('../lateExplanationRequests').outstanding(req.user.id) });
});

router.get('/late-explanations/history', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const start = String(req.query.start || now().startOf('month').toISODate());
  const end = String(req.query.end || now().endOf('month').toISODate());
  const userId = req.query.user_id == null || req.query.user_id === '' ? null : Number(req.query.user_id);
  if (
    !validDay(start) ||
    !validDay(end) ||
    start > end ||
    DateTime.fromISO(end).diff(DateTime.fromISO(start), 'days').days > 366 ||
    (userId !== null && (!Number.isSafeInteger(userId) || userId <= 0))
  )
    return res.status(400).json({ error: 'Choose a valid employee and an ordered date range of at most 367 days.' });
  res.json(require('../lateExplanationRequests').requestReport(start, end, userId));
});

router.get('/late-explanations/pending', requireAdmin, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const requests = db
    .prepare(
      `SELECT e.id,e.user_id,e.day,e.minutes_late,u.name
    FROM late_explanations e JOIN users u ON u.id=e.user_id
    WHERE e.status='PENDING' ORDER BY e.created_ts,e.id`,
    )
    .all();
  res.json({ requests });
});

router.post('/late-explanations', requireAuth, (req, res) => {
  const { day } = req.body;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (req.user.role !== 'EMPLOYEE')
    return res.status(403).json({ error: 'Employees submit explanations for their own dates.' });
  if (!validDay(day) || !reason || reason.length > 500)
    return res.status(400).json({ error: 'Choose a date and enter a reason of up to 500 characters.' });
  const result = db
    .transaction(() => {
      const user = getUser.get(req.user.id);
      const row = buildAttendanceReport(user, { user: req.user, query: { start: day, end: day } }).rows[0];
      if (row.lateExplanation) return { status: 409, error: 'An explanation already exists for this date.' };
      if (!row.late || row.leaveKind || row.approvedShortDay) {
        return { status: 409, error: 'This date has no unresolved late arrival to explain.' };
      }
      require('../lateExplanationRequests').requestForDay(user.id, day);
      db.prepare('INSERT INTO late_explanations (user_id,day,reason,minutes_late,created_ts) VALUES(?,?,?,?,?)').run(
        user.id,
        day,
        reason,
        row.minutesLate,
        now().toMillis(),
      );
      notifyAdmins({ title: 'Late explanation to review', body: `${user.name} · ${day}`, link: 'late-requests' });
      return { status: 201, ok: true };
    })
    .immediate();
  res.status(result.status).json(result.error ? { error: result.error } : { ok: true });
});

router.post(
  '/late-explanations/:id/approve',
  requireAdmin,
  require('../requestValidation').validateParams,
  (req, res) => {
    const approved = db
      .transaction(() => {
        const request = db.prepare('SELECT user_id,day FROM late_explanations WHERE id=?').get(Number(req.params.id));
        return request && approveLateExplanation(request.user_id, request.day, req.user.id);
      })
      .immediate();
    if (!approved)
      return res.status(409).json({ error: 'This explanation has already been handled or is no longer available.' });
    res.json({ ok: true });
  },
);

// ADMIN: any employee's day-by-day report.
router.get('/attendance', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = getUser.get(Number(req.query.user_id));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  const data = buildAttendanceReport(user, req);
  if (data.error) return res.status(400).json(data);
  res.json(data);
});

// Day-by-day attendance for the personal calendar. Employees always get their
// own; admins may pass ?user_id= to review any employee.
router.get('/my-attendance', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const asked = Number(req.query.user_id);
  const targetId = hasAdminAccess(req) && asked ? asked : req.user.id;
  const user = getUser.get(targetId);
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  const data = buildAttendanceReport(user, req);
  if (data.error) return res.status(400).json(data);
  res.json(data);
});

// ---- ADMIN: who forgot to clock out recently (team-wide) ----
// A finished attendance day that still ends IN or on BREAK means the clock-out
// is missing, so that day's hours are understated until it's corrected.
router.get('/missing-clockouts', requireAdmin, (req, res) => {
  const days = Math.min(60, Math.max(1, Number(req.query.days) || 7));
  const today = attendanceToday();
  const start = DateTime.fromISO(today, { zone: ZONE }).minus({ days }).toFormat('yyyy-LL-dd');
  const byUserDay = {};
  for (const e of allEventsBetween.all(start, DateTime.fromISO(today).plus({ days: 1 }).toISODate())) {
    const k = `${e.user_id}|${e.day}`;
    (byUserDay[k] = byUserDay[k] || []).push(e);
  }
  const names = {};
  const employees = {};
  for (const u of reportUsers.all())
    if (u.active) {
      names[u.id] = u.name;
      employees[u.id] = u;
    }
  const rows = [];
  for (const k of Object.keys(byUserDay)) {
    const [uid, day] = k.split('|');
    if (!employees[uid] || day >= attendanceToday(settings(employees[uid])) || liveForDay(employees[uid], day) !== null)
      continue; // today is still in progress
    if (!names[uid]) continue; // inactive employee
    const s = summarize(byUserDay[k], null); // no live tail: past day
    if (s.firstIn == null || s.state === 'OUT') continue;
    rows.push({
      user_id: Number(uid),
      name: names[uid],
      day,
      timezone: daySettings(employees[uid], day).timezone,
      firstIn: s.firstIn,
      state: s.state,
      workedMinutes: s.workedMinutes,
    });
  }
  rows.sort((a, b) => b.day.localeCompare(a.day) || a.name.localeCompare(b.name));
  res.json({ start, end: today, days, rows });
});

// ---- Whole-team monthly register grid ----
router.get('/register', requireAdmin, (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : now().toFormat('yyyy-LL');
  const start = `${month}-01`;
  const end = DateTime.fromISO(start, { zone: ZONE }).endOf('month').toFormat('yyyy-LL-dd');
  const days = eachDay(start, end);

  const holidaySet = {};
  for (const h of holidaysBetween.all(start, end)) holidaySet[h.date] = h;
  const workingSet = {};
  const workingDays = workingDaysBetween.all(start, end);
  for (const w of workingDays) workingSet[w.date] = true;

  const eventsByUserDay = {};
  for (const e of allEventsBetween.all(start, end)) {
    const k = `${e.user_id}|${e.day}`;
    (eventsByUserDay[k] = eventsByUserDay[k] || []).push(e);
  }
  const leaveByUserDay = {};
  for (const l of approvedLeavesOverlapping.all(end, start)) {
    for (const d of eachDay(l.start_date < start ? start : l.start_date, l.end_date > end ? end : l.end_date)) {
      leaveByUserDay[`${l.user_id}|${d}`] = l.kind;
    }
  }
  const markedPresent = new Set(fullDaysBetween.all(start, end).map(({ user_id, day }) => `${user_id}|${day}`));

  const users = reportUsers
    .all()
    .filter((u) => overlapsEmployment(u, start, end))
    .map((u) => {
      const cells = {};
      const totals = { present: 0, leave: 0, absent: 0 };
      for (const day of days) {
        const ev = eventsByUserDay[`${u.id}|${day}`];
        const s = ev ? summarize(ev, liveForDay(u, day)) : null;
        const status = classify(
          day,
          s,
          leaveByUserDay[`${u.id}|${day}`],
          holidaySet[day],
          day > attendanceToday(daySettings(u, day)),
          !!workingSet[day],
          u,
          markedPresent.has(`${u.id}|${day}`),
        );
        cells[day] = status;
        addAttendanceTotals(totals, status);
      }
      return {
        id: u.id,
        name: u.name,
        department: u.department,
        active: u.active,
        cells,
        totals,
        employmentWarning: !u.join_date || (!u.active && !u.exit_date) ? 'Employment dates need review.' : null,
      };
    });

  res.json({
    month,
    days,
    holidays: Object.fromEntries(
      Object.entries(holidaySet).map(([d, h]) => [d, h.name + (h.duration === 'HALF' ? ' (Half day)' : '')]),
    ),
    workingDays,
    users,
  });
});

module.exports = router;
module.exports.buildAttendanceReport = buildAttendanceReport;
