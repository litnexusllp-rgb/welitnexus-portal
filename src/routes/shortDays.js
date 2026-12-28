'use strict';

const router = require('express').Router();
const { db } = require('../db');
const { requireAuth, requireAdmin, hasAdminAccess } = require('../auth');
const { DateTime, ZONE, now, todayStr } = require('../time');
const { EFFECTIVE, calendarFrom, scheduledDays } = require('../leaveCalculation');
const { balances, syncBalance } = require('../leavePolicy');
const { resolveLateExplanation } = require('../lateExplanations');
const { settings, daySettings } = require('../attendanceSession');
const { employmentStatus } = require('../employment');
const { notify } = require('../notify');
const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
const error = (res, e) =>
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not update the Short Day request.' });
const get = (id) => db.prepare('SELECT * FROM short_day_requests WHERE id=?').get(id);
const user = (id) => db.prepare('SELECT * FROM users WHERE id=?').get(id);
const allowance = (id, month, exclude = null) =>
  db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN status='APPROVED' THEN minutes ELSE 0 END),0) AS used,
  COALESCE(SUM(CASE WHEN status='PENDING' THEN minutes ELSE 0 END),0) AS pending FROM short_day_requests
  WHERE user_id=? AND substr(date,1,7)=? AND status IN ('APPROVED','PENDING') AND id<>?`,
    )
    .get(id, month, exclude || 0);
function checkDuration(id, date, minutes, exclude = null) {
  if (
    db
      .prepare(
        "SELECT 1 FROM short_day_requests WHERE user_id=? AND date=? AND status='APPROVED' AND start_time IS NULL",
      )
      .get(id, date)
  ) {
    fail('This date is already marked as a Short Day.', 409);
  }
  const legacy = date < EFFECTIVE;
  const where = legacy ? 'substr(date,1,7)=?' : 'date=?';
  const { used } = db
    .prepare(
      `SELECT COALESCE(SUM(minutes),0) AS used FROM short_day_requests
    WHERE user_id=? AND ${where} AND status IN ('APPROVED','PENDING') AND id<>?`,
    )
    .get(id, legacy ? date.slice(0, 7) : date, exclude || 0);
  if (used + minutes > 120)
    fail(
      `Up to 120 Short Day minutes are allowed per ${legacy ? 'month' : 'date'}. ${120 - used} minute(s) available.`,
      409,
    );
}
function checkLeave(id, date) {
  if (
    db
      .prepare(
        "SELECT 1 FROM leaves WHERE user_id=? AND status IN ('APPROVED','PENDING') AND start_date<=? AND end_date>=? LIMIT 1",
      )
      .get(id, date, date)
  )
    fail('A full/half-day leave request already covers this date. Resolve it before requesting Short Day time.', 409);
}
router.use(requireAuth, (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.get('/pending', requireAdmin, (_req, res) =>
  res.json({
    requests: db
      .prepare(
        "SELECT s.*,u.name FROM short_day_requests s JOIN users u ON u.id=s.user_id WHERE s.status='PENDING' ORDER BY s.created_ts,s.id",
      )
      .all(),
  }),
);
router.get('/', (req, res) => {
  try {
    const id = req.query.user_id === undefined ? req.user.id : Number(req.query.user_id);
    if (!Number.isSafeInteger(id) || id < 1) fail('Choose a valid employee.');
    if (id !== req.user.id && !hasAdminAccess(req)) fail('Admins only', 403);
    if (!user(id) || user(id).role !== 'EMPLOYEE') fail('Choose an employee account.', 404);
    const month = req.query.month || todayStr().slice(0, 7);
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail('Choose a valid month.');
    const a = allowance(id, month);
    const requests = db.prepare('SELECT * FROM short_day_requests WHERE user_id=? ORDER BY date DESC,id DESC').all(id);
    const count = new Set(
      requests.filter((r) => r.date.startsWith(month) && r.status === 'APPROVED').map((r) => r.date),
    ).size;
    res.json({
      month,
      approved_days: count,
      leave_charge: balances(id, month + '-01').short_day,
      timezone: settings(user(id)).timezone,
      limit_minutes: 120,
      used_minutes: a.used,
      pending_minutes: a.pending,
      available_minutes: Math.max(0, 120 - a.used - a.pending),
      requests,
    });
  } catch (e) {
    error(res, e);
  }
});
function recordShortDay(req, res, admin, convertLeave = false) {
  try {
    if (!admin && req.user.role !== 'EMPLOYEE') fail('Use an employee account to request Short Day time.', 403);
    const record = db
      .transaction(() => {
        const original = convertLeave ? db.prepare('SELECT * FROM leaves WHERE id=?').get(Number(req.params.id)) : null;
        if (convertLeave && !original) fail('Leave request not found.', 404);
        if (original && (original.status !== 'APPROVED' || original.start_date !== original.end_date)) {
          fail(
            'Only an approved leave covering a single date can be converted. Refresh Leave History to check the request.',
            409,
          );
        }
        const id = original ? original.user_id : admin ? Number(req.body.user_id) : req.user.id;
        const employee = user(id);
        if (!employee || employee.role !== 'EMPLOYEE') fail('Employee not found.', 404);
        const date = original ? original.start_date : String(req.body.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !DateTime.fromISO(date, { zone: ZONE }).isValid)
          fail('Enter a valid date.');
        const dateOnly =
          Boolean(original) || (admin && req.body.start_time === undefined && req.body.minutes === undefined);
        const time = dateOnly ? null : String(req.body.start_time || '');
        const minutes = dateOnly ? null : Number(req.body.minutes);
        const timezone = admin ? daySettings(employee, date).timezone : settings(employee).timezone;
        let startTs = null;
        if (!dateOnly) {
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('Enter a valid start time.');
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) fail('Choose between one and 120 minutes.');
          const start = DateTime.fromISO(`${date}T${time}`, { zone: timezone });
          if (
            !start.isValid ||
            start.toFormat('yyyy-MM-dd HH:mm') !== `${date} ${time}` ||
            start.getPossibleOffsets().length !== 1
          )
            fail('Choose an unambiguous local date/time outside a daylight-saving transition.');
          if (start.plus({ minutes }).minus({ milliseconds: 1 }).toISODate() !== date)
            fail('Split Short Day time crossing midnight into separate requests for each date.');
          startTs = start.toMillis();
        }
        const recordedAt = now().toMillis();
        const past = startTs !== null && startTs <= recordedAt;
        if (!admin && past) fail('Request Short Day time in advance so management can approve it before it starts.');
        if (employmentStatus(employee, date)) fail('Confirm employment dates before requesting Short Day time.');
        if (!scheduledDays(date, calendarFrom(db))) fail('This date has no scheduled working time.');
        const reason = String((original ? original.reason : req.body.reason) || '')
          .trim()
          .slice(0, 500);
        if (dateOnly) {
          const existing = db
            .prepare(
              "SELECT * FROM short_day_requests WHERE user_id=? AND date=? AND status='APPROVED' ORDER BY id LIMIT 1",
            )
            .get(id, date);
          if (existing) {
            if (original) fail('This date already has an approved Short Day.', 409);
            return existing;
          }
          if (
            db.prepare("SELECT 1 FROM short_day_requests WHERE user_id=? AND date=? AND status='PENDING'").get(id, date)
          ) {
            fail('A Short Day request is pending for this date. Review it in Employees → Requests.', 409);
          }
        } else {
          checkDuration(id, date, minutes);
          const overlapping = db
            .prepare(
              "SELECT 1 FROM short_day_requests WHERE user_id=? AND status IN ('APPROVED','PENDING') AND start_ts<? AND start_ts+minutes*60000>? LIMIT 1",
            )
            .get(id, startTs + minutes * 60000, startTs);
          if (overlapping) fail('An existing Short Day request overlaps this time.', 409);
        }
        if (original) db.prepare("UPDATE leaves SET status='CANCELLED' WHERE id=?").run(original.id);
        checkLeave(id, date);
        const status = admin ? 'APPROVED' : 'PENDING';
        const note = original
          ? `Converted from approved leave #${original.id} by ${req.user.name}.`
          : admin
            ? past
              ? 'Recorded by admin after the start time.'
              : 'Recorded and approved by admin.'
            : '';
        const result = db
          .prepare(
            `INSERT INTO short_day_requests
        (user_id,date,start_time,timezone,start_ts,minutes,reason,created_ts,status,decided_by,decided_ts,admin_note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            date,
            time,
            timezone,
            startTs,
            minutes,
            reason,
            recordedAt,
            status,
            admin ? req.user.id : null,
            admin ? recordedAt : null,
            note,
          );
        if (admin) {
          resolveLateExplanation(id, date, req.user.id, 'SHORT_DAY', recordedAt);
          syncBalance(id);
        }
        if (original) {
          db.prepare('UPDATE leaves SET admin_note=? WHERE id=?').run(
            [
              original.admin_note,
              `Converted to Short Day #${result.lastInsertRowid} by ${req.user.name} on ${todayStr()}.`,
            ]
              .filter(Boolean)
              .join(' '),
            original.id,
          );
          notify(id, {
            type: 'LEAVE',
            title: 'Leave converted to Short Day',
            body: `Your approved leave on ${date} was converted to an approved Short Day by ${req.user.name}.`,
            link: 'leaves',
          });
        }
        return get(result.lastInsertRowid);
      })
      .immediate();
    res.json({ request: record });
  } catch (e) {
    error(res, e);
  }
}
router.post('/', (req, res) => recordShortDay(req, res, false));
router.post('/admin', requireAdmin, (req, res) => recordShortDay(req, res, true));
router.post('/admin/convert-leave/:id', requireAdmin, require('../requestValidation').validateParams, (req, res) =>
  recordShortDay(req, res, true, true),
);
router.post('/:id/cancel', require('../requestValidation').validateParams, (req, res) => {
  try {
    const result = db
      .transaction(() => {
        const r = get(Number(req.params.id));
        if (!r || r.user_id !== req.user.id) fail('Not found', 404);
        if (r.status !== 'PENDING') fail('Only pending requests can be cancelled.', 409);
        db.prepare("UPDATE short_day_requests SET status='CANCELLED',decided_by=?,decided_ts=? WHERE id=?").run(
          req.user.id,
          now().toMillis(),
          r.id,
        );
        return get(r.id);
      })
      .immediate();
    res.json({ request: result });
  } catch (e) {
    error(res, e);
  }
});
// Use the same validation for both the admin UI and scoped MCP requests.
function decideShortDay({ id, actor, decision, note = '', expected }) {
  const result = db
    .transaction(() => {
      const r = get(id);
      if (!r) fail('Not found', 404);
      if (
        expected &&
        (r.user_id !== expected.employee_id ||
          r.date !== expected.date ||
          r.start_time !== expected.start_time ||
          r.minutes !== expected.minutes ||
          r.timezone !== expected.timezone)
      )
        fail('Request details changed. Refresh the leave calendar.', 409);
      if (r.status !== 'PENDING') fail('Already decided.', 409);
      if (decision === 'APPROVED') {
        if (r.start_ts <= now().toMillis())
          fail(
            'Short Day time must be approved before it starts. Reject this expired request and review any attendance discrepancy.',
            409,
          );
        if (employmentStatus(user(r.user_id), r.date) || !scheduledDays(r.date, calendarFrom(db)))
          fail('The employment dates or working calendar changed. Review this request.', 409);
        checkDuration(r.user_id, r.date, r.minutes, r.id);
        checkLeave(r.user_id, r.date);
      }
      db.prepare('UPDATE short_day_requests SET status=?,decided_by=?,decided_ts=?,admin_note=? WHERE id=?').run(
        decision,
        actor,
        now().toMillis(),
        note,
        r.id,
      );
      if (decision === 'APPROVED') {
        resolveLateExplanation(r.user_id, r.date, actor, 'SHORT_DAY');
        syncBalance(r.user_id);
      }
      return get(r.id);
    })
    .immediate();
  notify(result.user_id, {
    type: 'LEAVE',
    title: 'Short Day ' + decision.toLowerCase(),
    body: `${result.date}, ${result.minutes} minutes: ${decision.toLowerCase()}.`,
    link: 'employees',
  });
  return result;
}
router.post('/:id/decide', requireAdmin, require('../requestValidation').validateParams, (req, res) => {
  try {
    const decision = String(req.body.decision || '').toUpperCase();
    if (!['APPROVED', 'REJECTED'].includes(decision)) fail('Choose approve or reject.');
    const result = decideShortDay({
      id: Number(req.params.id),
      actor: req.user.id,
      decision,
      note: String(req.body.note || '')
        .trim()
        .slice(0, 300),
    });
    res.json({ request: result });
  } catch (e) {
    error(res, e);
  }
});
router.decideShortDay = decideShortDay;

module.exports = router;
