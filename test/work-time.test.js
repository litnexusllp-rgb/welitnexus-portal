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
  const settings = (await request(employee)).body;
  assert.equal(settings.idle_ms, 300_000);
  assert.deepEqual(settings.active, { id });
  assert.equal(settings.team, null);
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

  const second = (await request(employee, '/start', {})).body.session;
  now += settings.heartbeat_ms;
  const lastSeen = now;
  await request(employee, '/heartbeat', { id: second.id });
  now += 3 * settings.heartbeat_ms;
  const reconnected = (await request(employee, '/heartbeat', { id: second.id })).body.session;
  assert.equal(reconnected.stop_reason, 'disconnected');
  assert.equal(reconnected.ended_at, lastSeen);
  assert.equal((await request(employee, '/start', {})).status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM events').get().total, 0);
});
