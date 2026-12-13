'use strict';

const router = require('express').Router();
const { db } = require('../db');
const { requireAuth, hasAdminAccess } = require('../auth');
const { id: validId } = require('../requestValidation');

const IDLE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const LEASE_MS = 3 * HEARTBEAT_MS;
const HISTORY_LIMIT = 100;

const expire = db.prepare(`
  UPDATE work_time_sessions SET ended_at = last_seen_at, stop_reason = 'disconnected'
  WHERE ended_at IS NULL AND last_seen_at <= ?
`);
const findOpen = db.prepare('SELECT id FROM work_time_sessions WHERE user_id = ? AND ended_at IS NULL');
const start = db.prepare(`
  INSERT INTO work_time_sessions (user_id, started_at, last_seen_at, client_id, task_id, client_name, task_title)
  VALUES (@userId, @now, @now, @clientId, @taskId, @clientName, @taskTitle)
`);
const approvedClients = `
  SELECT c.id, CASE WHEN p.name IS NULL THEN c.name ELSE p.name || ' / ' || c.name END AS name
  FROM clients c LEFT JOIN clients p ON p.id = c.parent_id
  WHERE c.active = 1 AND c.approval = 'APPROVED'
`;
const listClients = db.prepare(`${approvedClients} ORDER BY name COLLATE NOCASE, c.id`);
const findClient = db.prepare(`${approvedClients} AND c.id = ?`);
const ownTasks = `
  SELECT t.id, t.title, t.client_id FROM tasks t LEFT JOIN clients c ON c.id = t.client_id
  WHERE t.assignee_id = ? AND (t.client_id IS NULL OR (c.active = 1 AND c.approval = 'APPROVED'))
`;
const listTasks = db.prepare(`
  ${ownTasks} ORDER BY CASE t.status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END,
  t.title COLLATE NOCASE, t.id
`);
const findTask = db.prepare(`${ownTasks} AND t.id = ?`);
const heartbeat = db.prepare(`
  UPDATE work_time_sessions SET last_seen_at = MAX(last_seen_at, ?)
  WHERE id = ? AND user_id = ? AND ended_at IS NULL
`);
const stop = db.prepare(`
  UPDATE work_time_sessions SET ended_at = MAX(last_seen_at, ?), stop_reason = ?
  WHERE id = ? AND user_id = ? AND ended_at IS NULL
`);
const get = db.prepare(`
  SELECT id, started_at, last_seen_at, ended_at, stop_reason, client_name, task_title
  FROM work_time_sessions WHERE id = ? AND user_id = ?
`);
const history = db.prepare(`
  SELECT id, started_at, last_seen_at, ended_at, stop_reason, client_name, task_title
  FROM work_time_sessions WHERE user_id = ? ORDER BY started_at DESC, id DESC LIMIT ?
`);
const team = db.prepare(`
  SELECT sessions.id, users.name, sessions.started_at, sessions.last_seen_at, sessions.ended_at,
    sessions.stop_reason, sessions.client_name, sessions.task_title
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
    clients: listClients.all(),
    tasks: listTasks.all(userId),
    history: history.all(userId, HISTORY_LIMIT),
    team: canSeeTeam ? team.all(HISTORY_LIMIT) : null,
  };
});
router.get('/', (req, res) => res.json(read.immediate(req.user.id, hasAdminAccess(req))));

const begin = db.transaction((userId, { requestedClientId, clientLabel, taskId, taskLabel }) => {
  const now = Date.now();
  expire.run(now - LEASE_MS);
  if (findOpen.get(userId)) {
    return { status: 409, error: 'A work timer is already running. Stop it before starting again.' };
  }
  const task = taskId == null ? null : findTask.get(userId, taskId);
  if (taskId != null && !task) return { status: 400, error: 'Choose a task assigned to you.' };
  if (requestedClientId != null && task?.client_id != null && task.client_id !== requestedClientId) {
    return { status: 400, error: 'Choose a task that matches the selected client.' };
  }
  const clientId = requestedClientId ?? task?.client_id ?? null;
  if (clientId != null && clientLabel) return { status: 400, error: 'Use the selected client or a custom name.' };
  const client = clientId == null ? null : findClient.get(clientId);
  if (clientId != null && !client) return { status: 400, error: 'Choose an active, approved client.' };
  const { lastInsertRowid } = start.run({
    userId,
    now,
    clientId,
    taskId,
    clientName: client?.name ?? (clientLabel || null),
    taskTitle: task?.title ?? (taskLabel || null),
  });
  return { session: get.get(lastInsertRowid, userId) };
});
router.post('/start', (req, res) => {
  const { client_id, client_label = '', task_id, task_label = '' } = req.body;
  if (typeof client_label !== 'string' || client_label.trim().length > 160) {
    return res.status(400).json({ error: 'Enter a client name of up to 160 characters.' });
  }
  if (client_id != null && !validId(client_id)) return res.status(400).json({ error: 'Choose a valid client.' });
  if (task_id != null && !validId(task_id)) return res.status(400).json({ error: 'Choose a valid task.' });
  if (typeof task_label !== 'string' || task_label.trim().length > 160 || (task_id != null && task_label.trim())) {
    return res.status(400).json({ error: 'Select a task or enter a description of up to 160 characters.' });
  }
  const result = begin.immediate(req.user.id, {
    requestedClientId: client_id == null ? null : Number(client_id),
    clientLabel: client_label.trim(),
    taskId: task_id == null ? null : Number(task_id),
    taskLabel: task_label.trim(),
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json(result);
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
