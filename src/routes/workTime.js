'use strict';

const router = require('express').Router();
const { db } = require('../db');
const { requireAuth, hasAdminAccess } = require('../auth');

const IDLE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const LEASE_MS = 3 * HEARTBEAT_MS;
const HISTORY_LIMIT = 100;

const expire = db.prepare(`
  UPDATE work_time_sessions SET ended_at = last_seen_at, stop_reason = 'disconnected'
  WHERE ended_at IS NULL AND last_seen_at <= ?
`);
const findOpen = db.prepare('SELECT id FROM work_time_sessions WHERE user_id = ? AND ended_at IS NULL');
const start = db.prepare('INSERT INTO work_time_sessions (user_id, started_at, last_seen_at) VALUES (?, ?, ?)');
const heartbeat = db.prepare(`
  UPDATE work_time_sessions SET last_seen_at = MAX(last_seen_at, ?)
  WHERE id = ? AND user_id = ? AND ended_at IS NULL
`);
const stop = db.prepare(`
  UPDATE work_time_sessions SET ended_at = MAX(last_seen_at, ?), stop_reason = ?
  WHERE id = ? AND user_id = ? AND ended_at IS NULL
`);
const get = db.prepare(`
  SELECT id, started_at, last_seen_at, ended_at, stop_reason
  FROM work_time_sessions WHERE id = ? AND user_id = ?
`);
const history = db.prepare(`
  SELECT id, started_at, last_seen_at, ended_at, stop_reason
  FROM work_time_sessions WHERE user_id = ? ORDER BY started_at DESC, id DESC LIMIT ?
`);
const team = db.prepare(`
  SELECT sessions.id, users.name, sessions.started_at, sessions.last_seen_at, sessions.ended_at, sessions.stop_reason
  FROM work_time_sessions sessions JOIN users ON users.id = sessions.user_id
  ORDER BY sessions.started_at DESC, sessions.id DESC LIMIT ?
`);

router.use(requireAuth, (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const read = db.transaction((userId, canSeeTeam) => {
  const now = Date.now();
  expire.run(now - LEASE_MS);
  return {
    idle_ms: IDLE_MS,
    heartbeat_ms: HEARTBEAT_MS,
    active: findOpen.get(userId) ?? null,
    history: history.all(userId, HISTORY_LIMIT),
    team: canSeeTeam ? team.all(HISTORY_LIMIT) : null,
  };
});
router.get('/', (req, res) => res.json(read.immediate(req.user.id, hasAdminAccess(req))));

const begin = db.transaction((userId) => {
  const now = Date.now();
  expire.run(now - LEASE_MS);
  if (findOpen.get(userId)) return null;
  const { lastInsertRowid } = start.run(userId, now, now);
  return get.get(lastInsertRowid, userId);
});
router.post('/start', (req, res) => {
  const session = begin.immediate(req.user.id);
  if (!session)
    return res.status(409).json({ error: 'A work timer is already running. Stop it before starting again.' });
  res.status(201).json({ session });
});

const change = db.transaction((action, sessionId, userId, reason) => {
  const now = Date.now();
  expire.run(now - LEASE_MS);
  if (action === 'stop') stop.run(now, reason, sessionId, userId);
  else heartbeat.run(now, sessionId, userId);
  return get.get(sessionId, userId);
});

const STOP_REASONS = ['manual', 'idle', 'locked', 'closed'];
for (const action of ['heartbeat', 'stop']) {
  router.post('/' + action, (req, res) => {
    const { id, reason } = req.body;
    if (!Number.isSafeInteger(id) || id < 1 || (action === 'stop' && !STOP_REASONS.includes(reason))) {
      return res.status(400).json({ error: 'Invalid work timer request.' });
    }
    const session = change.immediate(action, id, req.user.id, reason);
    if (!session) return res.status(404).json({ error: 'Work timer not found.' });
    res.json({ session });
  });
}

module.exports = router;
