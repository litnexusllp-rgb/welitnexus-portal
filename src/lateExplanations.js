'use strict';

const { db } = require('./db');
const { now } = require('./time');

const fullDaysBetween = db.prepare(
  `SELECT o.user_id, o.day FROM attendance_day_overrides o
   WHERE o.full_day=1 AND o.day BETWEEN ? AND ?
   AND NOT EXISTS (SELECT 1 FROM leaves l WHERE l.user_id=o.user_id AND l.status='APPROVED'
     AND l.start_date<=o.day AND l.end_date>=o.day)`,
);

const setLateNormalOverride = db.prepare(`
  INSERT INTO attendance_day_overrides (user_id, day, ignore_late, updated_by, updated_ts)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id, day) DO UPDATE SET
    ignore_late = excluded.ignore_late,
    full_day = CASE WHEN excluded.ignore_late = 0 THEN 0 ELSE attendance_day_overrides.full_day END,
    updated_by = excluded.updated_by,
    updated_ts = excluded.updated_ts
`);

const decide = db.prepare(`
  UPDATE late_explanations SET status=?, resolution=?, decided_by=?, decided_ts=?
  WHERE user_id=? AND day=? AND status='PENDING'
`);

function resolveLateExplanation(userId, day, adminId, resolution, timestamp = now().toMillis()) {
  decide.run('RESOLVED', resolution, adminId, timestamp, userId, day);
  require('./lateExplanationRequests').processRequest(userId, day, adminId, resolution, timestamp);
}

function markFullDay(userId, day, adminId) {
  const timestamp = now().toMillis();
  setLateNormalOverride.run(userId, day, 1, adminId, timestamp);
  db.prepare('UPDATE attendance_day_overrides SET full_day=1 WHERE user_id=? AND day=?').run(userId, day);
  resolveLateExplanation(userId, day, adminId, 'FULL_DAY', timestamp);
}

function approveLateExplanation(userId, day, adminId) {
  const timestamp = now().toMillis();
  const result = decide.run('APPROVED', 'EXCUSED', adminId, timestamp, userId, day);
  if (result.changes) {
    setLateNormalOverride.run(userId, day, 1, adminId, timestamp);
    require('./lateExplanationRequests').processRequest(userId, day, adminId, 'EXCUSED', timestamp);
  }
  return result.changes === 1;
}

module.exports = {
  fullDaysBetween,
  setLateNormalOverride,
  resolveLateExplanation,
  approveLateExplanation,
  markFullDay,
};
