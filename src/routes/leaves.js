'use strict';

const asyncRoute = require('../asyncRoute');
const express = require('express');
const { db } = require('../db');
const { requireAuth, requireAdmin, hasAdminAccess } = require('../auth');
const { DateTime, ZONE, now, todayStr, inclusiveDays, attendanceToday } = require('../time');
const { resolveLateExplanation } = require('../lateExplanations');
const { employmentStatus } = require('../employment');
const { notify, notifyAdmins } = require('../notify');
const { flagAbsences, lastCompletedAttendanceDay } = require('../autoAbsence');
const {
  CATEGORIES,
  PAID_EXCEPTION,
  describeLeave,
  describeLeaves,
  balances: leaveBalances,
  syncBalance,
  syncAllBalancesAsync,
  normalizeLeave,
  assertAvailable,
} = require('../leavePolicy');
const { estimateDeduction, savedDeduction } = require('../salaryDeduction');
const { calendarFrom, scheduledDays, leavePayOverrides, payOverridesInRange } = require('../leaveCalculation');
const { day: validDay } = require('../requestValidation');
const { summarize } = require('../compute');
const { daySettings } = require('../attendanceSession');

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const insertLeave = db.prepare(
  `INSERT INTO leaves (user_id, start_date, end_date, kind, category, reason, status, days, created_ts, emergency_type, deduction_quote_json)
   VALUES (@user_id, @start_date, @end_date, @kind, @category, @reason, 'PENDING', @days, @created_ts, @emergency_type, @deduction_quote_json)`,
);
const leavesForUser = db.prepare(`SELECT * FROM leaves WHERE user_id = ? ORDER BY start_date DESC`);
const getLeave = db.prepare(`SELECT * FROM leaves WHERE id = ?`);
const allPending = db.prepare(
  `SELECT l.*, u.name, u.leave_balance FROM leaves l JOIN users u ON u.id = l.user_id
   WHERE l.status = 'PENDING' ORDER BY l.created_ts ASC`,
);
const allLeaves = db.prepare(
  `SELECT l.*, u.name, u.leave_balance FROM leaves l JOIN users u ON u.id = l.user_id ORDER BY l.start_date DESC LIMIT 200`,
);
// Existing pending/approved leaves for a user that overlap a [start,end] range.
const overlappingLeaves = db.prepare(
  `SELECT id FROM leaves WHERE user_id = ? AND status IN ('PENDING','APPROVED')
   AND start_date <= ? AND end_date >= ? AND id <> ? LIMIT 1`,
);
const findOverlap = (userId, leave, excludeId = 0) =>
  overlappingLeaves.get(userId, leave.end_date, leave.start_date, excludeId);
const setStatus = db.prepare(
  `UPDATE leaves SET status = ?, decided_by = ?, decided_ts = ?, admin_note = ? WHERE id = ?`,
);
const getUser = db.prepare(`SELECT * FROM users WHERE id = ?`);
const presentLeave = (leave) => {
  const { deduction_quote_json, pay_overrides_json, ...fields } = describeLeave(leave);
  return { ...fields, deduction_estimate: savedDeduction(leave) };
};
const present = (leaves) =>
  describeLeaves(leaves).map((leave) => {
    const { deduction_quote_json, pay_overrides_json, ...fields } = leave;
    return { ...fields, deduction_estimate: savedDeduction(leave) };
  });
const fail = (res, e) =>
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not update leave. Please try again.' });
const personalLeaveUnavailable = (res) =>
  res.status(403).json({ error: 'Personal leave is not available for admin accounts.' });

const approvedPayOverrides = db.prepare(
  "SELECT * FROM leaves WHERE user_id=? AND status='APPROVED' AND pay_overrides_json IS NOT NULL ORDER BY id",
);
const workPunches = db.prepare('SELECT type, ts FROM events WHERE user_id=? AND day=? ORDER BY ts,id');
const confirmedWorkday = db.prepare('SELECT 1 FROM attendance_day_overrides WHERE user_id=? AND day=? AND full_day=1');

function checkWorkedDateCredit(user, leave) {
  const linked = Object.entries(leavePayOverrides(leave)).filter(([, adjustment]) => adjustment.work_date);
  if (!linked.length) return;
  const calendar = calendarFrom(db);
  const usage = new Map();
  function addUsage(row, workDate) {
    const days = row.kind === 'HALF' ? 0.5 : 1;
    usage.set(workDate, (usage.get(workDate) || 0) + days);
  }
  for (const row of approvedPayOverrides.all(user.id)) {
    if (row.id === leave.id) continue;
    for (const adjustment of Object.values(leavePayOverrides(row))) {
      if (adjustment.work_date) addUsage(row, adjustment.work_date);
    }
  }
  for (const [leaveDate, { work_date: workDate }] of linked) {
    if (!validDay(workDate) || workDate >= leaveDate || workDate > attendanceToday(daySettings(user, workDate))) {
      throw Object.assign(new Error('Choose a date already worked before the leave date.'), { status: 400 });
    }
    const punches = summarize(workPunches.all(user.id, workDate), null);
    if (
      employmentStatus(user, workDate) === 'NOT_EMPLOYED' ||
      (!(punches.valid && punches.workedMinutes > 0) && !confirmedWorkday.get(user.id, workDate))
    ) {
      throw Object.assign(new Error('There is no recorded work for this employee on the selected work date.'), {
        status: 409,
      });
    }
    if (!scheduledDays(leaveDate, calendar)) {
      throw Object.assign(new Error('Select a scheduled working date for the leave.'), { status: 409 });
    }
    addUsage(leave, workDate);
    if (usage.get(workDate) > 1) {
      throw Object.assign(new Error('This work date has already been used for the available compensatory leave.'), {
        status: 409,
      });
    }
  }
}

function linkNewLeaveToWorkDate(user, leave, workDate) {
  if (!workDate) return;
  if (leave.category !== PAID_EXCEPTION || leave.start_date !== leave.end_date) {
    throw Object.assign(new Error('Link a work date to a single date of paid exception leave.'), { status: 400 });
  }
  leave.pay_overrides_json = JSON.stringify({ [leave.start_date]: { mode: 'PAID', work_date: workDate } });
  checkWorkedDateCredit(user, leave);
}

function checkShortDays(userId, leave) {
  if (
    db
      .prepare(
        "SELECT 1 FROM short_day_requests WHERE user_id=? AND status IN ('PENDING','APPROVED') AND date BETWEEN ? AND ? LIMIT 1",
      )
      .get(userId, leave.start_date, leave.end_date)
  ) {
    throw Object.assign(
      new Error(
        'Short Day time already covers a date in this request. Resolve the overlapping time with management before recording full/half-day leave.',
      ),
      { status: 409 },
    );
  }
}

function employeeEditThrough(leave) {
  const lastDay = leave.kind === 'HALF' ? leave.start_date : leave.end_date;
  return DateTime.fromISO(lastDay, { zone: ZONE }).plus({ days: 1 }).toISODate();
}

function employeeLeaveHistory(userId, month) {
  const current = syncBalance(userId);
  const balances =
    require('../requestValidation').month(month) && month !== current.monthly_regular.month
      ? leaveBalances(userId, month + '-01')
      : current;
  const today = todayStr();
  const leaves = present(leavesForUser.all(userId)).map((leave) => {
    if (leave.status !== 'APPROVED') return leave;
    const employee_edit_through = employeeEditThrough(leave);
    return {
      ...leave,
      employee_edit_through,
      employee_can_edit: Boolean(employee_edit_through && today <= employee_edit_through),
    };
  });
  const activity = { taken_days: 0, upcoming_days: 0, pending_days: 0, pending_requests: 0 };
  for (const leave of leaves) {
    const start = leave.start_date > balances.period.start ? leave.start_date : balances.period.start;
    const last = leave.kind === 'HALF' ? leave.start_date : leave.end_date;
    const end = last < balances.period.end ? last : balances.period.end;
    if (start > end) continue;
    if (leave.status === 'PENDING') activity.pending_requests++;
    for (const line of leave.date_lines) {
      if (line.date < start || line.date > end) continue;
      if (leave.status === 'PENDING') activity.pending_days += line.scheduled_days;
      else if (leave.status === 'APPROVED')
        activity[line.date <= today ? 'taken_days' : 'upcoming_days'] += line.scheduled_days;
    }
  }
  return { balance: balances.balance, balances, activity, leaves };
}

// Server-authoritative payment preview; employees can preview only themselves.
router.post('/preview', requireAuth, (req, res) => {
  const userId = Number(req.body.user_id || req.user.id);
  const admin = hasAdminAccess(req);
  if (userId !== req.user.id && !admin) return res.status(403).json({ error: 'Admins only' });
  const user = getUser.get(userId);
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  if (user.role === 'ADMIN') return personalLeaveUnavailable(res);
  try {
    const leave = {
      ...normalizeLeave(req.body, { allowPast: admin, requireReason: false, allowPaidException: admin }),
      user_id: userId,
      status: admin ? 'APPROVED' : 'PENDING',
    };
    if (admin) linkNewLeaveToWorkDate(user, leave, req.body.work_date);
    assertAvailable(userId, leave);
    res.json({
      leave: { ...describeLeave(leave), deduction_estimate: estimateDeduction(userId, leave) },
      balances: syncBalance(userId),
      categories: CATEGORIES,
    });
  } catch (e) {
    return fail(res, e);
  }
});

// Apply for leave.
router.post('/', requireAuth, (req, res) => {
  if (req.user.role === 'ADMIN') return personalLeaveUnavailable(res);
  try {
    const leave = { ...normalizeLeave(req.body), user_id: req.user.id, status: 'PENDING' };
    const created = db
      .transaction(() => {
        checkShortDays(req.user.id, leave);
        if (findOverlap(req.user.id, leave))
          throw Object.assign(new Error('You already have a leave request covering some of these dates.'), {
            status: 409,
          });
        assertAvailable(req.user.id, leave);
        const info = insertLeave.run({
          ...leave,
          user_id: req.user.id,
          created_ts: now().toMillis(),
          deduction_quote_json: JSON.stringify(estimateDeduction(req.user.id, leave)),
        });
        return getLeave.get(info.lastInsertRowid);
      })
      .immediate();
    res.json({ leave: presentLeave(created), balances: syncBalance(req.user.id) });
  } catch (e) {
    return fail(res, e);
  }
});

// My leave history + balance.
router.get('/mine', requireAuth, (req, res) => {
  if (req.user.role === 'ADMIN') return personalLeaveUnavailable(res);
  res.json(employeeLeaveHistory(req.user.id, req.query.month));
});

// Employee cancels their own pending request.
router.post('/:id/cancel', require('../requestValidation').validateParams, requireAuth, (req, res) => {
  try {
    const leave = db
      .transaction(() => {
        const existing = getLeave.get(Number(req.params.id));
        if (!existing || existing.user_id !== req.user.id) throw Object.assign(new Error('Not found'), { status: 404 });
        if (existing.status !== 'PENDING')
          throw Object.assign(new Error('Only pending leaves can be cancelled'), { status: 409 });
        setStatus.run('CANCELLED', req.user.id, now().toMillis(), '', existing.id);
        return getLeave.get(existing.id);
      })
      .immediate();
    res.json({ leave: presentLeave(leave), balances: syncBalance(req.user.id) });
  } catch (e) {
    return fail(res, e);
  }
});

// ADMIN: mark leave for an employee directly (phone-in sick days, etc.).
// Recorded as already APPROVED and the employee is told.
// Past dates are allowed here on purpose (recording what already happened).
const insertApprovedLeave = db.prepare(
  `INSERT INTO leaves (user_id, start_date, end_date, kind, category, reason, status, days, decided_by, decided_ts, created_ts, emergency_type, deduction_quote_json, pay_overrides_json)
   VALUES (@user_id, @start_date, @end_date, @kind, @category, @reason, 'APPROVED', @days, @decided_by, @decided_ts, @created_ts, @emergency_type, @deduction_quote_json, @pay_overrides_json)`,
);
router.post('/admin', requireAdmin, (req, res) => {
  const user = getUser.get(Number(req.body.user_id));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  if (user.role === 'ADMIN') return personalLeaveUnavailable(res);
  let leaveId;
  let leave;
  try {
    leave = {
      ...normalizeLeave(req.body, { allowPast: true, requireReason: false, allowPaidException: true }),
      user_id: user.id,
      status: 'APPROVED',
    };
    if (leave.category === PAID_EXCEPTION && !leave.reason) {
      throw Object.assign(new Error('Enter a reason for the paid leave exception.'), { status: 400 });
    }
    db.transaction(() => {
      const endpoints = [leave.start_date, leave.end_date].map((date) => employmentStatus(user, date));
      if (endpoints.includes('NOT_EMPLOYED') || (!user.active && endpoints.some(Boolean))) {
        throw Object.assign(new Error('Choose dates within the employee’s employment period.'), { status: 400 });
      }
      checkShortDays(user.id, leave);
      const overlap = findOverlap(user.id, leave);
      if (overlap && req.body.replace_auto_absence === true && leave.start_date === leave.end_date) {
        const existing = getLeave.get(overlap.id);
        if (
          existing.status === 'PENDING' &&
          existing.start_date === leave.start_date &&
          existing.end_date === leave.end_date &&
          existing.reason === `Auto-flagged: no clock-in on ${leave.start_date}`
        ) {
          setStatus.run('CANCELLED', req.user.id, now().toMillis(), 'Replaced by admin-recorded leave.', existing.id);
        }
      }
      if (findOverlap(user.id, leave)) {
        throw Object.assign(new Error(`${user.name} already has a pending or approved leave covering these dates.`), {
          status: 409,
        });
      }
      linkNewLeaveToWorkDate(user, leave, req.body.work_date);
      assertAvailable(user.id, leave);
      leaveId = insertApprovedLeave.run({
        ...leave,
        user_id: user.id,
        decided_by: req.user.id,
        decided_ts: now().toMillis(),
        created_ts: now().toMillis(),
        pay_overrides_json: leave.pay_overrides_json ?? null,
        deduction_quote_json: JSON.stringify(estimateDeduction(user.id, leave)),
      }).lastInsertRowid;
      if (req.body.replace_auto_absence === true && leave.start_date === leave.end_date) {
        resolveLateExplanation(user.id, leave.start_date, req.user.id, leave.kind === 'HALF' ? 'HALF_DAY' : 'LEAVE');
      }
      syncBalance(user.id);
    }).immediate();
  } catch (e) {
    return fail(res, e);
  }
  const recordedLeave = presentLeave(getLeave.get(leaveId));
  notify(user.id, {
    type: 'LEAVE',
    title: 'Leave recorded for you',
    body: `${req.user.name} recorded ${CATEGORIES[leave.category]}: ${leave.start_date}${leave.end_date !== leave.start_date ? ' to ' + leave.end_date : ''}. ${recordedLeave.paid_days} paid, ${recordedLeave.unpaid_days} unpaid day(s).`,
    link: 'leaves',
  });
  res.json({ leave: recordedLeave, balances: syncBalance(user.id) });
});

// Preview and save share the same restrictions. A replacement ID prevents a
// second submission from overwriting an edit made against the same original.
function approvedEdit(req) {
  const original = getLeave.get(Number(req.params.id));
  const admin = hasAdminAccess(req);
  if (!original || (!admin && original.user_id !== req.user.id)) {
    throw Object.assign(new Error('Leave request not found.'), { status: 404 });
  }
  if (original.status !== 'APPROVED') {
    throw Object.assign(new Error('This leave is no longer an editable approval. Refresh Leave History.'), {
      status: 409,
    });
  }
  const editThrough = employeeEditThrough(original);
  if (!admin && (!editThrough || todayStr() > editThrough)) {
    throw Object.assign(new Error('The edit window has closed. Contact an admin to correct this leave.'), {
      status: 403,
    });
  }
  const leave = {
    ...original,
    ...normalizeLeave(
      { ...original, ...req.body },
      {
        allowPast: true,
        requireReason: false,
        allowPaidException: admin || original.category === PAID_EXCEPTION,
      },
    ),
  };
  const scheduleChanged = ['start_date', 'end_date', 'kind'].some((key) => leave[key] !== original[key]);
  if (!admin && original.category === PAID_EXCEPTION && (scheduleChanged || leave.category !== original.category)) {
    throw Object.assign(new Error('An admin must change the dates, duration, or category of a paid leave exception.'), {
      status: 403,
    });
  }
  if (!admin && original.pay_overrides_json && (scheduleChanged || leave.category !== original.category)) {
    throw Object.assign(
      new Error('An admin must change the dates, duration, or category of leave with a pay override.'),
      { status: 403 },
    );
  }
  leave.pay_overrides_json = payOverridesInRange(original, leave);
  if (!admin && leave.start_date < original.start_date && leave.start_date < now().minus({ days: 1 }).toISODate()) {
    throw Object.assign(new Error('Contact an admin to add leave dates two or more days in the past.'), {
      status: 403,
    });
  }
  if (scheduleChanged) {
    const user = getUser.get(original.user_id);
    const endpoints = [leave.start_date, leave.end_date].map((date) => employmentStatus(user, date));
    if (endpoints.includes('NOT_EMPLOYED') || (!user.active && endpoints.some(Boolean))) {
      throw Object.assign(new Error('Choose dates within the employee’s employment period.'), { status: 400 });
    }
    checkShortDays(original.user_id, leave);
    if (findOverlap(original.user_id, leave, original.id)) {
      throw Object.assign(new Error('Another pending or approved leave overlaps these dates.'), { status: 409 });
    }
  }
  if (scheduleChanged || leave.category !== original.category) assertAvailable(original.user_id, leave, original.id);
  if (scheduleChanged) checkWorkedDateCredit(getUser.get(original.user_id), leave);
  return { original, leave, admin };
}

router.post('/:id/edit/preview', requireAuth, require('../requestValidation').validateParams, (req, res) => {
  try {
    const { leave } = approvedEdit(req);
    res.json({ leave: { ...describeLeave(leave), deduction_estimate: estimateDeduction(leave.user_id, leave) } });
  } catch (e) {
    return fail(res, e);
  }
});

const supersedeLeave = db.prepare("UPDATE leaves SET status='CANCELLED', admin_note=? WHERE id=?");
const setLeaveNote = db.prepare('UPDATE leaves SET admin_note=? WHERE id=?');

const setLeavePay = db.prepare(
  'UPDATE leaves SET pay_overrides_json=?, deduction_quote_json=?, admin_note=? WHERE id=?',
);
router.post('/:id/pay', requireAdmin, require('../requestValidation').validateParams, (req, res) => {
  const { day, mode, work_date: requestedWorkDate } = req.body;
  if (
    !validDay(day) ||
    !['AUTO', 'PAID', 'UNPAID'].includes(mode) ||
    (requestedWorkDate && (mode !== 'PAID' || !validDay(requestedWorkDate)))
  ) {
    return res.status(400).json({ error: 'Choose a valid date and leave pay setting.' });
  }
  try {
    const result = db
      .transaction(() => {
        const leave = getLeave.get(Number(req.params.id));
        if (!leave) throw Object.assign(new Error('Leave request not found.'), { status: 404 });
        const dateLine = describeLeave(leave).date_lines.find((line) => line.date === day);
        if (leave.status !== 'APPROVED' || !dateLine) {
          throw Object.assign(
            new Error('This date is no longer covered by this approved leave. Refresh the calendar.'),
            { status: 409 },
          );
        }
        if (mode !== 'AUTO' && !scheduledDays(day, calendarFrom(db))) {
          throw Object.assign(new Error('This date has no scheduled working time.'), { status: 409 });
        }
        const overrides = leavePayOverrides(leave);
        const adjustment = overrides[day];
        const workDate = mode === 'PAID' && requestedWorkDate === undefined ? adjustment?.work_date : requestedWorkDate;
        const previous = adjustment?.mode || adjustment || 'AUTO';
        if (mode !== previous || (workDate || '') !== (adjustment?.work_date || '')) {
          if (mode === 'AUTO') delete overrides[day];
          else overrides[day] = workDate ? { mode, work_date: workDate } : mode;
          leave.pay_overrides_json = Object.keys(overrides).length ? JSON.stringify(overrides) : null;
          if (workDate) checkWorkedDateCredit(getUser.get(leave.user_id), leave);
          const quote = estimateDeduction(leave.user_id, leave);
          const before = adjustment?.work_date ? `${previous} (work date ${adjustment.work_date})` : previous;
          const after = workDate ? `${mode} (work date ${workDate})` : mode;
          const note = `Leave pay for ${day}: ${before} → ${after} by ${req.user.name} on ${todayStr()}.`;
          setLeavePay.run(
            leave.pay_overrides_json,
            JSON.stringify(quote),
            [leave.admin_note, note].filter(Boolean).join(' '),
            leave.id,
          );
        }
        return { leave: presentLeave(getLeave.get(leave.id)), balances: syncBalance(leave.user_id) };
      })
      .immediate();
    res.json(result);
  } catch (e) {
    return fail(res, e);
  }
});

router.post('/:id/edit', requireAuth, require('../requestValidation').validateParams, (req, res) => {
  try {
    const result = db
      .transaction(() => {
        const { original, leave, admin } = approvedEdit(req);
        if (leave.category === PAID_EXCEPTION && !leave.reason) {
          throw Object.assign(new Error('Enter a reason for the paid leave exception.'), { status: 400 });
        }
        const changed = ['start_date', 'end_date', 'kind', 'category', 'reason', 'emergency_type'].some(
          (key) => leave[key] !== original[key],
        );
        if (!changed) return { leave: presentLeave(original), balances: syncBalance(original.user_id) };

        const quote = estimateDeduction(leave.user_id, leave);
        const id = insertApprovedLeave.run({ ...leave, deduction_quote_json: JSON.stringify(quote) }).lastInsertRowid;
        const change = `Edited by ${req.user.name} on ${todayStr()}.`;
        supersedeLeave.run(
          [original.admin_note, `${change} Replaced by request #${id}.`].filter(Boolean).join(' '),
          original.id,
        );
        setLeaveNote.run(`${change} Replaces request #${original.id}.`, id);
        const notification = {
          type: 'LEAVE',
          title: 'Approved leave updated',
          body: `${req.user.name} edited approved leave from ${original.start_date}–${original.end_date} to ${leave.start_date}–${leave.end_date} (${CATEGORIES[leave.category]}, ${leave.kind === 'HALF' ? 'half day' : 'full day(s)'}).`,
          link: 'leaves',
        };
        if (admin) notify(leave.user_id, notification);
        else notifyAdmins(notification);
        return { leave: presentLeave(getLeave.get(id)), balances: syncBalance(leave.user_id) };
      })
      .immediate();
    res.json(result);
  } catch (e) {
    return fail(res, e);
  }
});

// Split an approved full-day request without rewriting the original decision.
router.post('/:id/half-day', requireAdmin, require('../requestValidation').validateParams, (req, res) => {
  const { day } = req.body;
  if (!require('../requestValidation').day(day)) return res.status(400).json({ error: 'Choose a valid date.' });
  try {
    const result = db
      .transaction(() => {
        const original = getLeave.get(Number(req.params.id));
        if (!original) throw Object.assign(new Error('Leave request not found.'), { status: 404 });
        if (
          original.status !== 'APPROVED' ||
          original.kind !== 'FULL' ||
          day < original.start_date ||
          day > original.end_date
        ) {
          throw Object.assign(
            new Error('This date is no longer covered by this approved full-day request. Refresh the calendar.'),
            { status: 409 },
          );
        }
        const date = DateTime.fromISO(day, { zone: ZONE });
        const segments = [];
        if (original.start_date < day) {
          segments.push({
            start_date: original.start_date,
            end_date: date.minus({ days: 1 }).toISODate(),
            kind: 'FULL',
          });
        }
        segments.push({ start_date: day, end_date: day, kind: 'HALF' });
        if (day < original.end_date) {
          segments.push({ start_date: date.plus({ days: 1 }).toISODate(), end_date: original.end_date, kind: 'FULL' });
        }

        const adjustedAt = now().toMillis();
        const auditNote = `Adjusted ${day} to half-day leave.`;
        const updateNote = db.prepare('UPDATE leaves SET admin_note=? WHERE id=?');
        db.prepare("UPDATE leaves SET status='CANCELLED' WHERE id=?").run(original.id);
        if (findOverlap(original.user_id, original)) {
          throw Object.assign(
            new Error('Another leave request overlaps these dates. Resolve it before adjusting this request.'),
            { status: 409 },
          );
        }
        checkShortDays(original.user_id, original);
        const ids = segments.map((segment) => {
          const id = insertApprovedLeave.run({
            ...original,
            ...segment,
            pay_overrides_json: payOverridesInRange(original, segment),
            days: segment.kind === 'HALF' ? 0.5 : inclusiveDays(segment.start_date, segment.end_date),
            decided_by: req.user.id,
            decided_ts: adjustedAt,
            deduction_quote_json: null,
          }).lastInsertRowid;
          updateNote.run(`Replaces request #${original.id}. ${auditNote}`, id);
          return id;
        });
        updateNote.run(
          [original.admin_note, `${auditNote} Replaced by ${ids.map((id) => '#' + id).join(', ')}.`]
            .filter(Boolean)
            .join(' '),
          original.id,
        );
        return { leaves: present(ids.map((id) => getLeave.get(id))), balances: syncBalance(original.user_id) };
      })
      .immediate();
    res.json(result);
  } catch (e) {
    return fail(res, e);
  }
});

// ADMIN: run the no-show check now (normally runs daily on a schedule).
// Optional ?day=yyyy-mm-dd, else the most recently completed shift day.
router.post(
  '/flag-absences',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day))
      ? String(req.query.day)
      : lastCompletedAttendanceDay();
    const created = flagAbsences(day);
    await syncAllBalancesAsync();
    res.json({ day, created, leaves: present(allPending.all()) });
  }),
);

// ADMIN: list pending + recent.
router.get(
  '/pending',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    await syncAllBalancesAsync();
    res.json({ leaves: present(allPending.all()) });
  }),
);
router.get(
  '/all',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    await syncAllBalancesAsync();
    res.json({ leaves: present(allLeaves.all()) });
  }),
);

// ADMIN: who is on leave now or upcoming (approved leaves ending today or later).
const upcomingApproved = db.prepare(
  `SELECT l.*, u.name FROM leaves l JOIN users u ON u.id = l.user_id
   WHERE l.status = 'APPROVED' AND l.end_date >= ? ORDER BY l.start_date ASC`,
);
router.get('/upcoming', requireAdmin, (_req, res) => res.json({ leaves: present(upcomingApproved.all(todayStr())) }));

// ADMIN: per-employee leave balance + days taken (last 30 days and this year).
const activeUsersForLeave = db.prepare(
  `SELECT id, name, department, leave_balance FROM users WHERE active = 1 AND role = 'EMPLOYEE' ORDER BY name COLLATE NOCASE`,
);
const approvedOverlap = db.prepare(
  `SELECT * FROM leaves
   WHERE status = 'APPROVED' AND start_date <= ? AND end_date >= ?`,
);
router.get(
  '/summary',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    await syncAllBalancesAsync();
    const today = todayStr();
    const win0 = now().minus({ days: 29 }).toFormat('yyyy-LL-dd');
    const yearStart = now().startOf('year').toFormat('yyyy-LL-dd');
    const taken30 = {};
    const takenYear = {};
    for (const leave of describeLeaves(approvedOverlap.all(today, win0 < yearStart ? win0 : yearStart))) {
      for (const line of leave.date_lines) {
        if (line.date > today) continue;
        if (line.date >= win0) taken30[leave.user_id] = (taken30[leave.user_id] || 0) + line.scheduled_days;
        if (line.date >= yearStart) takenYear[leave.user_id] = (takenYear[leave.user_id] || 0) + line.scheduled_days;
      }
    }
    const rows = activeUsersForLeave.all().map((u) => ({
      id: u.id,
      name: u.name,
      department: u.department,
      balance: u.leave_balance,
      balances: syncBalance(u.id),
      taken30: taken30[u.id] || 0,
      takenYear: takenYear[u.id] || 0,
    }));
    res.json({ rows });
  }),
);

// ADMIN: one employee's full leave history (for the balance breakdown).
router.get('/for/:userId', require('../requestValidation').validateParams, requireAdmin, (req, res) => {
  const user = getUser.get(Number(req.params.userId));
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  res.json(employeeLeaveHistory(user.id, req.query.month));
});

// ADMIN: approve / reject. Deducts balance on approval.
// Shared decision workflow for the admin console and explicitly scoped MCP approvals.
function decideLeave({ id, actor, decision, note = '', expected }) {
  let leave;
  db.transaction(() => {
    leave = getLeave.get(id);
    if (!leave) throw Object.assign(new Error('Not found'), { status: 404 });
    if (
      expected &&
      (leave.user_id !== expected.employee_id ||
        leave.start_date !== expected.start_date ||
        leave.end_date !== expected.end_date ||
        leave.kind !== expected.kind)
    )
      throw Object.assign(new Error('Request details changed. Refresh the leave calendar.'), { status: 409 });
    if (leave.status !== 'PENDING') throw Object.assign(new Error('Already decided'), { status: 409 });
    if (decision === 'APPROVED') {
      checkShortDays(leave.user_id, leave);
      normalizeLeave(leave, { allowPast: true, requireReason: false });
      assertAvailable(leave.user_id, leave, leave.id);
    }
    setStatus.run(decision, actor, now().toMillis(), note, leave.id);
    syncBalance(leave.user_id);
  }).immediate();
  notify(leave.user_id, {
    type: 'LEAVE',
    title: decision === 'APPROVED' ? 'Leave approved' : 'Leave rejected',
    body: `Your ${CATEGORIES[leave.category]} from ${leave.start_date}${leave.end_date !== leave.start_date ? ' to ' + leave.end_date : ''} was ${decision.toLowerCase()}. ${describeLeave(leave).paid_days} paid, ${describeLeave(leave).unpaid_days} unpaid day(s)${note ? ` — ${note}` : ''}.`,
    link: 'leaves',
  });
  return { leave: presentLeave(getLeave.get(leave.id)), balances: syncBalance(leave.user_id) };
}
router.post('/:id/decide', require('../requestValidation').validateParams, requireAdmin, (req, res) => {
  const decision = String(req.body.decision || '').toUpperCase();
  const note = String(req.body.note || '').slice(0, 300);
  if (!['APPROVED', 'REJECTED'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be APPROVED or REJECTED' });
  }
  try {
    res.json(decideLeave({ id: Number(req.params.id), actor: req.user.id, decision, note }));
  } catch (e) {
    return fail(res, e);
  }
});
router.decideLeave = decideLeave;

module.exports = router;
