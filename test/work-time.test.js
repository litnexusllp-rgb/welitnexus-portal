'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('work timer isolates employee sessions, stops on idle and expires disconnected timers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-work-time-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_CONSOLE_REQUIRED = 'on';
  const { db } = require('../src/db');
  const router = require('../src/routes/workTime');
  const addUser = (name, role) => {
    const { lastInsertRowid } = db
      .prepare(
        `
      INSERT INTO users (name, email, password_hash, role, created_ts) VALUES (?, ?, 'test', ?, 0)
    `,
      )
      .run(name, name + '@example.test', role);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
  };
  const employee = addUser('Employee', 'EMPLOYEE');
  const colleague = addUser('Colleague', 'EMPLOYEE');
  const admin = addUser('Admin', 'ADMIN');
  const addClient = db.prepare('INSERT INTO clients(name, approval, parent_id, created_ts) VALUES (?, ?, ?, 0)');
  const parent = addClient.run('Parent client', 'APPROVED', null).lastInsertRowid;
  const client = addClient.run('Client file', 'APPROVED', parent).lastInsertRowid;
  const pending = addClient.run('Pending client', 'PENDING', null).lastInsertRowid;
  const addTask = db.prepare(
    'INSERT INTO tasks(title, assignee_id, assigned_by, client_id, created_ts, updated_ts) VALUES (?, ?, ?, ?, 0, 0)',
  );
  const assigned = addTask.run('Month-end close', employee.id, admin.id, client).lastInsertRowid;
  const otherTask = addTask.run('Another employee task', colleague.id, admin.id, client).lastInsertRowid;
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => {
    Date.now = originalNow;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function request(user, endpoint = '/', payload, consoleSession = false) {
    return new Promise((resolve, reject) => {
      const req = {
        user,
        adminConsole: consoleSession,
        url: endpoint,
        body: payload,
        method: payload ? 'POST' : 'GET',
      };
      const res = {
        statusCode: 200,
        set() {},
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(body) {
          resolve({ status: this.statusCode, body });
        },
      };
      router.handle(req, res, (error) => reject(error || new Error('Route did not respond')));
    });
  }

  assert.equal((await request(null)).status, 401);
  const attempts = await Promise.all([request(employee, '/start', {}), request(employee, '/start', {})]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  const first = attempts.find(({ status }) => status === 201).body.session;
  const { id } = first;
  assert.equal(first.client_name, null);
  assert.equal(first.task_title, null);
  const settings = (await request(employee)).body;
  assert.equal(settings.idle_ms, 300_000);
  assert.deepEqual(settings.active, { id });
  assert.equal(settings.team, null);
  assert.deepEqual(
    settings.clients.find((entry) => entry.id === client),
    { id: client, name: 'Parent client / Client file' },
  );
  assert.ok(!settings.clients.some((entry) => entry.id === pending));
  assert.deepEqual(settings.tasks, [{ id: assigned, title: 'Month-end close', client_id: client }]);
  assert.deepEqual((await request(colleague)).body.history, []);
  assert.equal((await request(colleague, '/stop', { id, reason: 'manual' })).status, 404);
  assert.equal((await request(colleague, '/heartbeat', { id })).status, 404);
  assert.equal((await request(admin)).body.team, null);
  assert.equal((await request(admin, '/', undefined, true)).body.team[0].name, employee.name);
  assert.equal((await request(employee, '/stop', { id, reason: 'invalid' })).status, 400);

  while (now + settings.heartbeat_ms < first.started_at + settings.idle_ms) {
    now += settings.heartbeat_ms;
    const pulse = (await request(employee, '/heartbeat', { id })).body.session;
    assert.equal(pulse.last_seen_at, now);
  }
  now = first.started_at + settings.idle_ms;
  const stopped = (await request(employee, '/stop', { id, reason: 'idle' })).body.session;
  assert.equal(stopped.stop_reason, 'idle');
  assert.equal(stopped.ended_at, now);
  now += 1000;
  assert.deepEqual((await request(employee, '/heartbeat', { id })).body.session, stopped);
  assert.deepEqual((await request(employee, '/stop', { id, reason: 'manual' })).body.session, stopped);
  assert.equal((await request(employee)).body.active, null);

  for (const invalid of [
    { task_id: otherTask },
    { client_id: pending },
    { client_id: parent, task_id: assigned },
    { task_id: assigned, task_label: 'Conflicting description' },
    { task_id: assigned, client_label: 'Conflicting name' },
    { client_label: 'a'.repeat(161) },
    { task_label: 'y'.repeat(161) },
  ]) {
    assert.equal((await request(employee, '/start', invalid)).status, 400);
  }
  const second = (await request(employee, '/start', { task_id: assigned })).body.session;
  assert.equal(second.client_name, 'Parent client / Client file');
  assert.equal(second.task_title, 'Month-end close');
  db.prepare('DELETE FROM tasks WHERE id = ?').run(assigned);
  db.prepare('UPDATE clients SET name = ? WHERE id = ?').run('Renamed file', client);
  now += settings.heartbeat_ms;
  const lastSeen = now;
  await request(employee, '/heartbeat', { id: second.id });
  now += 3 * settings.heartbeat_ms;
  const reconnected = (await request(employee, '/heartbeat', { id: second.id })).body.session;
  assert.equal(reconnected.stop_reason, 'disconnected');
  assert.equal(reconnected.ended_at, lastSeen);
  assert.equal(reconnected.task_title, second.task_title);
  assert.equal(reconnected.client_name, second.client_name);
  const reported = (await request(admin, '/', undefined, true)).body.team.find((entry) => entry.id === second.id);
  assert.equal(reported.task_title, second.task_title);
  assert.equal(reported.client_name, second.client_name);
  const custom = await request(employee, '/start', { client_id: parent, task_label: '  Client meeting  ' });
  assert.equal(custom.status, 201);
  assert.equal(custom.body.session.client_name, 'Parent client');
  assert.equal(custom.body.session.task_title, 'Client meeting');
  await request(employee, '/stop', { id: custom.body.session.id, reason: 'manual' });
  const typed = await request(employee, '/start', { client_label: '  One-off client ', task_label: 'Review' });
  assert.equal(typed.status, 201);
  assert.equal(typed.body.session.client_name, 'One-off client');
  assert.equal(typed.body.session.task_title, 'Review');
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM clients').get().total, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM events').get().total, 0);
});
