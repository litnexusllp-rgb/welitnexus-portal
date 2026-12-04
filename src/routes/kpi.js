'use strict';

// Monthly KPI report per employee — the raw numbers the partners use to
// decide bonuses: attendance, hours, task throughput & punctuality, leave
// taken, and acknowledged achievement points.

const asyncRoute = require('../asyncRoute');
const express = require('express');
const { db } = require('../db');
const { requireAdmin, requireAuth, hasAdminAccess } = require('../auth');
const { now, dayFromTs, DateTime, ZONE, attendanceToday } = require('../time');
const { summarize } = require('../compute');
const asana = require('../asana');
const { employmentStatus, overlapsEmployment } = require('../employment');
const { fullDaysBetween } = require('../lateExplanations');
const { calendarFrom, scheduledDays } = require('../leaveCalculation');

const { daySettings, liveForDay, shiftInstant } = require('../attendanceSession');
const router = express.Router();

// Punctuality = clocked in by the employee's shift start (+ a grace window).
// Each employee's shift start lives on their profile (users.shift_start, HH:mm);
// when blank it falls back to the firm default. Grace is firm-wide.
const SHIFT_START_HOUR = Math.min(23, Math.max(0, Number(process.env.SHIFT_START_HOUR ?? 16)));
const SHIFT_GRACE_MIN = Math.max(0, Number(process.env.SHIFT_GRACE_MIN ?? 15));

// Parse an employee's shift start into {h, m}, falling back to the firm default.
function shiftStartOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (m) return { h: Number(m[1]), m: Number(m[2]) };
  return { h: SHIFT_START_HOUR, m: 0 };
}
const fmtHHmm = (s) => (s.h < 10 ? '0' : '') + s.h + ':' + (s.m < 10 ? '0' : '') + s.m;

const activeUsers = db.prepare(
  `SELECT id, name, department, title, shift_start, attendance_timezone, attendance_cutover, leave_balance, active, join_date, exit_date FROM users ORDER BY name COLLATE NOCASE`,
);
const eventsBetween = db.prepare(
  `SELECT user_id, type, ts, day FROM events WHERE day >= ? AND day <= ? ORDER BY user_id, ts, id`,
);
const doneTasksBetween = db.prepare(
  `SELECT assignee_id, due_date, updated_ts FROM tasks WHERE status = 'DONE' AND updated_ts >= ? AND updated_ts <= ?`,
);
const openTasksNow = db.prepare(
  `SELECT assignee_id, COUNT(*) AS c FROM tasks WHERE status != 'DONE' GROUP BY assignee_id`,
);
const approvedLeaves = db.prepare(
  `SELECT user_id, start_date, end_date, kind FROM leaves
   WHERE status = 'APPROVED' AND start_date <= ? AND end_date >= ?`,
);
const lateNormalOverridesBetween = db.prepare(
  `SELECT user_id, day FROM attendance_day_overrides WHERE ignore_late = 1 AND day >= ? AND day <= ?`,
);
const achievementsBetween = db.prepare(
  `SELECT user_id, status, points FROM achievements WHERE date >= ? AND date <= ?`,
);

// Inclusive day overlap between [aStart,aEnd] and [bStart,bEnd] (ISO strings).
function overlapDays(aStart, aEnd, bStart, bEnd) {
  const s = aStart > bStart ? aStart : bStart;
  const e = aEnd < bEnd ? aEnd : bEnd;
  if (e < s) return 0;
  return Math.round(DateTime.fromISO(e, { zone: ZONE }).diff(DateTime.fromISO(s, { zone: ZONE }), 'days').days) + 1;
}

// Build the KPI payload for a month. Shared by the admin worksheet and the
// employee's own "My performance" view (which filters to just their row).
async function buildKpi(req) {
  await require('../leavePolicy').syncAllBalancesAsync();
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : now().toFormat('yyyy-LL');
  const start = `${month}-01`;
  const end = DateTime.fromISO(start, { zone: ZONE }).endOf('month').toFormat('yyyy-LL-dd');
  const startMs = DateTime.fromISO(start, { zone: ZONE }).startOf('day').toMillis();
  const endMs = DateTime.fromISO(end, { zone: ZONE }).endOf('day').toMillis();

  // Each active user's shift start (parsed once) for the punctuality check.
  const users = activeUsers.all().filter((u) => overlapsEmployment(u, start, end));
  const userById = new Map(users.map((u) => [String(u.id), u]));
  const invalidDays = {};
  const userShift = {};
  for (const u of users) userShift[u.id] = shiftStartOf(u.shift_start);

  // --- attendance: group events by user+day, summarize each day ---
  const byUserDay = {};
  for (const e of eventsBetween.all(start, end)) {
    const k = `${e.user_id}|${e.day}`;
    (byUserDay[k] = byUserDay[k] || []).push(e);
  }
  // Approved leave dates are excluded from punctuality.
  const leaveDates = new Set();
  const halfHolidays = new Set(
    db
      .prepare("SELECT date FROM holidays WHERE duration='HALF' AND date>=? AND date<=?")
      .all(start, end)
      .map((h) => h.date),
  );
  const lateNormalDays = new Set(lateNormalOverridesBetween.all(start, end).map((r) => `${r.user_id}|${r.day}`));
  for (const l of approvedLeaves.all(end, start)) {
    if (l.kind === 'HALF') {
      leaveDates.add(`${l.user_id}|${l.start_date}`);
      continue;
    }
    let date = DateTime.fromISO(l.start_date > start ? l.start_date : start, { zone: ZONE });
    const last = l.end_date < end ? l.end_date : end;
    while (date.isValid && date.toISODate() <= last) {
      leaveDates.add(`${l.user_id}|${date.toISODate()}`);
      date = date.plus({ days: 1 });
    }
  }
  const attendance = {}; // user_id -> { days, minutes, present, onTime }
  for (const k of Object.keys(byUserDay)) {
    const [uid, day] = k.split('|');
    const employee = userById.get(uid);
    if (!employee || employmentStatus(employee, day) === 'NOT_EMPLOYED') continue;
    const s = summarize(byUserDay[k], liveForDay(employee, day));
    if (s.valid === false) {
      invalidDays[uid] = (invalidDays[uid] || 0) + 1;
      continue;
    }
    const a = (attendance[uid] = attendance[uid] || { days: 0, minutes: 0, present: 0, onTime: 0 });
    a.days += halfHolidays.has(day) ? 0.5 : 1;
    a.minutes += s.workedMinutes;
    // Punctuality: was the first clock-in by THIS employee's shift start (+ grace)?
    if (s.firstIn != null && !leaveDates.has(k) && !halfHolidays.has(day)) {
      const start = shiftInstant(day, daySettings(employee, day));
      if (start === null && !lateNormalDays.has(k)) continue; // ambiguous schedule is excluded from punctuality
      a.present += 1;
      const cutoff = start + SHIFT_GRACE_MIN * 60000;
      if (s.firstIn <= cutoff || lateNormalDays.has(k)) a.onTime += 1;
    }
  }
  const calendar = calendarFrom(db);
  for (const { user_id, day } of fullDaysBetween.all(start, end)) {
    if (byUserDay[`${user_id}|${day}`]) continue;
    const employee = userById.get(String(user_id));
    if (!employee || employmentStatus(employee, day) || day > attendanceToday(daySettings(employee, day))) continue;
    const a = (attendance[user_id] = attendance[user_id] || { days: 0, minutes: 0, present: 0, onTime: 0 });
    a.days += scheduledDays(day, calendar);
  }

  // --- tasks completed in the month ---
  // Asana is the team's real task system, so read from there when it's
  // configured; otherwise fall back to the portal's own task table.
  const tasks = {}; // user_id -> { done, onTime }
  const openNow = {};
  let taskSource = 'portal';
  if (asana.enabled()) {
    try {
      const stats = await asana.kpiTaskStats(start, end);
      for (const [uid, s2] of Object.entries(stats)) {
        tasks[uid] = { done: s2.done, onTime: s2.onTime };
        openNow[uid] = s2.open;
      }
      taskSource = 'asana';
    } catch (e) {
      console.error('KPI: Asana unavailable, using portal tasks —', e.message);
    }
  }
  if (taskSource === 'portal') {
    for (const t of doneTasksBetween.all(startMs, endMs)) {
      const r = (tasks[t.assignee_id] = tasks[t.assignee_id] || { done: 0, onTime: 0 });
      r.done += 1;
      if (!t.due_date || dayFromTs(t.updated_ts) <= t.due_date) r.onTime += 1;
    }
    for (const r of openTasksNow.all()) openNow[r.assignee_id] = r.c;
  }

  // --- approved leave days falling inside the month ---
  const leaveDays = {}; // user_id -> days
  for (const l of approvedLeaves.all(end, start)) {
    const employee = userById.get(String(l.user_id));
    if (!employee) continue;
    const from = employee.join_date && employee.join_date > start ? employee.join_date : start;
    const to = employee.exit_date && employee.exit_date < end ? employee.exit_date : end;
    const d = overlapDays(l.start_date, l.end_date, from, to);
    if (!d) continue;
    leaveDays[l.user_id] = (leaveDays[l.user_id] || 0) + (l.kind === 'HALF' ? 0.5 : d);
  }

  // --- achievements in the month ---
  const ach = {}; // user_id -> { logged, acknowledged, points, pending }
  for (const a of achievementsBetween.all(start, end)) {
    const r = (ach[a.user_id] = ach[a.user_id] || { logged: 0, acknowledged: 0, points: 0, pending: 0 });
    r.logged += 1;
    if (a.status === 'ACKNOWLEDGED') {
      r.acknowledged += 1;
      r.points += a.points;
    }
    if (a.status === 'PENDING') r.pending += 1;
  }

  const rows = users.map((u) => {
    const a = attendance[u.id] || { days: 0, minutes: 0, present: 0, onTime: 0 };
    const t = tasks[u.id] || { done: 0, onTime: 0 };
    const x = ach[u.id] || { logged: 0, acknowledged: 0, points: 0, pending: 0 };
    return {
      id: u.id,
      name: u.name,
      invalidAttendanceDays: invalidDays[u.id] || 0,
      employmentWarning: !u.join_date || (!u.active && !u.exit_date) ? 'Employment dates need review.' : null,
      department: u.department,
      title: u.title,
      shiftStart: fmtHHmm(userShift[u.id]),
      daysPresent: a.days,
      hoursWorked: Math.round((a.minutes / 60) * 10) / 10,
      punctualPct: a.present ? Math.round((a.onTime / a.present) * 100) : null,
      lateDays: a.present - a.onTime,
      tasksDone: t.done,
      tasksOnTime: t.onTime,
      onTimePct: t.done ? Math.round((t.onTime / t.done) * 100) : null,
      openTasks: openNow[u.id] || 0,
      leaveDays: leaveDays[u.id] || 0,
      leaveBalance: u.leave_balance,
      achievementsLogged: x.logged,
      achievementsAcknowledged: x.acknowledged,
      achievementsPending: x.pending,
      points: x.points,
    };
  });

  return { month, start, end, rows, shiftStart: SHIFT_START_HOUR, graceMin: SHIFT_GRACE_MIN, taskSource };
}

// ADMIN: the whole-team bonus worksheet.
router.get(
  '/',
  requireAdmin,
  asyncRoute(async (req, res) => res.json(await buildKpi(req))),
);

// One person's KPI row. Employees always get their own; admins may pass
// ?user_id= to review any employee.
router.get(
  '/me',
  requireAuth,
  asyncRoute(async (req, res) => {
    const asked = Number(req.query.user_id);
    const targetId = hasAdminAccess(req) && asked ? asked : req.user.id;
    const data = await buildKpi(req);
    res.json({ ...data, rows: data.rows.filter((r) => r.id === targetId), viewingUserId: targetId });
  }),
);

module.exports = router;
