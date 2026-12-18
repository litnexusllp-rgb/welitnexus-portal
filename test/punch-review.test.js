'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punch-review-'));
process.env.DB_PATH = path.join(dir, 'review.db');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'synthetic-review-secret';
process.env.TZ_OFFICE = 'Asia/Kolkata';
process.env.ATTENDANCE_CUTOVER_HOUR = '8';
const { db } = require('../src/db');
const auth = require('../src/auth');
const app = require('express')();
app.use(
  require('express').json(),
  require('cookie-parser')(),
  auth.loadUser,
  require('../src/requestValidation').validateRequest,
);
app.use('/', require('../src/routes/punchRequests'));
const server = app.listen(0, '127.0.0.1');
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
function user(name, role = 'EMPLOYEE') {
  return Number(
    db
      .prepare(
        "INSERT INTO users(name,email,role,password_hash,created_ts,join_date) VALUES(?,?,?,'unused',0,'2026-01-01')",
      )
      .run(name, name + '@example.test', role).lastInsertRowid,
  );
}
const admin = user('Admin', 'ADMIN');
async function call(url, body, uid = admin) {
  const cookie = auth.COOKIE + '=' + auth.issueToken(db.prepare('SELECT * FROM users WHERE id=?').get(uid));
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/' + url, {
    method: body ? 'POST' : 'GET',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}
const day = '2026-12-18',
  next = '2026-12-19';
const ts = (time, date = day) => Date.parse(date + 'T' + time + '+05:30');
const events = (uid) => db.prepare('SELECT * FROM events WHERE user_id=? ORDER BY ts').all(uid);
const seed = (name, times) => {
  const uid = user(name);
  times.forEach(([type, time]) =>
    db
      .prepare("INSERT INTO events(user_id,day,type,ts,device,note) VALUES(?,?,?,?,'PC','original')")
      .run(uid, day, type, ts(time)),
  );
  return uid;
};
const submit = async (uid, type, time, target, date = day) => {
  const result = await call(
    '',
    {
      day,
      type,
      time,
      event_date: date,
      operation: target ? 'EDIT' : 'ADD',
      target_event_id: target?.id,
      reason: 'Please correct',
    },
    uid,
  );
  assert.equal(result.status, 200, JSON.stringify(result));
  return result.request.id;
};
const review = (id) => call(id + '/review');
const save = (id, version, punches, uid = admin) =>
  call(id + '/review', { version, punches, note: 'Checked punches' }, uid);
const move = (id, time, event_date = day) => ({ id, time, event_date, action: 'MOVE' });
const remove = (id) => ({ id, action: 'REMOVE' });
const pending = (id) =>
  assert.equal(db.prepare('SELECT status FROM punch_requests WHERE id=?').get(id).status, 'PENDING');

test('remove a duplicate pair and retime the requested start in one approval with full history', async () => {
  const uid = seed('Pair', [
    ['IN', '11:44:13'],
    ['BREAK_START', '14:25:01'],
    ['BREAK_END', '14:25:45'],
    ['BREAK_START', '14:26:04'],
    ['BREAK_END', '14:26:55'],
    ['BREAK_START', '18:21:19'],
    ['BREAK_END', '18:54:04'],
  ]);
  const original = events(uid);
  const [, a, b, c, d] = original;
  db.prepare("INSERT INTO event_break_details VALUES(?,'OTHER','Original detail'),(?,'COMPANY_APPROVED',NULL)").run(
    a.id,
    c.id,
  );
  const id = await submit(uid, 'BREAK_START', '13:58', c);
  const quick = await call(id + '/decide', { decision: 'APPROVED' });
  assert.equal(quick.code, 'PUNCH_REVIEW');
  const { version, events: before } = await review(id);
  assert.equal(before[1].break_reason, 'Original detail');
  const invalid = await save(id, version, [remove(a.id), move(c.id, '13:58')]);
  assert.equal(invalid.status, 409);
  pending(id);
  assert.deepEqual(events(uid), original);
  assert.deepEqual((await review(id)).events, before);
  assert.equal((await call('history')).rows.length, 0);
  const payload = [remove(a.id), remove(b.id), move(c.id, '13:58')];
  const results = await Promise.all([save(id, version, payload), save(id, version, payload)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(events(uid), [original[0], { ...c, ts: ts('13:58') }, d, ...original.slice(5)]);
  const entry = (await call('history')).rows[0];
  assert.deepEqual(entry.before, before);
  assert.equal(entry.after[1].break_type, 'COMPANY_APPROVED');
  assert.equal(entry.admin_note, 'Checked punches');
  assert.equal(entry.reviewer, 'Admin');
  assert.equal(entry.reason, 'Please correct');
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND title='Punch correction approved'").get(uid)
      .n,
    1,
  );
  db.prepare("UPDATE events SET note='later' WHERE id=?").run(c.id);
  assert.deepEqual((await call('history')).rows[0], entry);
});

test('reuse an existing break for two separate ADD requests without duplicate punches or truncating seconds', async () => {
  const uid = seed('SameMinute', [
    ['IN', '16:12:23'],
    ['BREAK_START', '19:05:06'],
    ['BREAK_END', '19:05:19'],
  ]);
  const start = await submit(uid, 'BREAK_START', '18:30');
  const end = await submit(uid, 'BREAK_END', '19:05');
  const original = events(uid);
  const stale = await review(end);
  assert.equal((await save(start, (await review(start)).version, [move(original[1].id, '18:30')])).status, 200);
  pending(end);
  assert.equal((await save(end, stale.version, [])).status, 409);
  assert.equal((await save(end, (await review(end)).version, [])).status, 200);
  assert.deepEqual(events(uid), [original[0], { ...original[1], ts: ts('18:30') }, original[2]]);
});

test('move an existing end for a missing-punch request and reject foreign, duplicate or unrelated changes', async () => {
  const uid = seed('End', [
    ['IN', '16:27'],
    ['BREAK_START', '18:25'],
    ['BREAK_END', '19:06'],
  ]);
  const id = await submit(uid, 'BREAK_END', '18:38');
  const { version } = await review(id);
  const original = events(uid);
  const correction = move(original[2].id, '18:38');
  for (const punches of [
    [],
    [move(original[2].id, '18:39')],
    [correction, remove(1)],
    [correction, correction],
    [correction, remove(original[0].id)],
    [move(original[2].id, '28:00')],
    [{ ...correction, event_date: '2026-12-22' }],
    [null],
  ]) {
    assert.ok([400, 409].includes((await save(id, version, punches)).status));
    pending(id);
    assert.deepEqual(events(uid), original);
  }
  assert.equal((await call(id + '/review', undefined, uid)).status, 403);
  assert.equal((await call('history', undefined, uid)).status, 403);
  assert.equal((await save(id, version, [correction], uid)).status, 403);
  assert.equal((await save(id, version, [correction])).status, 200);
  assert.equal(events(uid)[2].ts, ts('18:38'));
});
test('a punch recorded during review prevents overwriting the session', async () => {
  const uid = seed('Busy', [
    ['IN', '16:27'],
    ['BREAK_START', '18:25'],
  ]);
  const id = await submit(uid, 'BREAK_END', '18:38');
  const { version } = await review(id);
  db.prepare("INSERT INTO events(user_id,day,type,ts) VALUES(?,?,'OUT',?)").run(uid, day, ts('20:00'));
  const res = await save(id, version, [{ action: 'ADD', type: 'BREAK_END', time: '18:38', event_date: day }]);
  assert.match(res.error, /changed during review/);
  pending(id);
  assert.equal(events(uid).at(-1).type, 'OUT');
});
test('overnight approval belongs to the original workday, rejection cannot write a draft', async () => {
  const uid = seed('Night', [['IN', '16:00']]);
  const id = await submit(uid, 'OUT', '02:00', null, next);
  const { version, request } = await review(id);
  assert.equal(request.event_date, next);
  const punches = [{ action: 'ADD', event_date: next, type: 'OUT', time: '02:00' }];
  assert.equal((await call(id + '/decide', { decision: 'REJECTED', punches })).status, 400);
  assert.equal((await save(id, version, punches)).status, 200);
  assert.equal(events(uid)[1].ts, ts('02:00', next));
  assert.equal(events(uid)[1].day, day);
});

test('a quick approval also archives its full original timeline and rejects stale edits', async () => {
  const uid = seed('Quick', [
    ['IN', '11:15'],
    ['OUT', '19:00'],
  ]);
  const initial = events(uid);
  const id = await submit(uid, 'OUT', '19:10', initial[1]);
  const other = await submit(uid, 'OUT', '19:20', initial[1]);
  const { version } = await review(other);
  assert.equal((await call(id + '/decide', { decision: 'APPROVED' })).status, 200);
  const entry = (await call('history')).rows.find((e) => e.id === id);
  assert.deepEqual(
    entry.before.map((e) => e.ts),
    initial.map((e) => e.ts),
  );
  assert.equal(entry.after[1].ts, ts('19:10'));
  assert.equal((await review(other)).status, 409);
  assert.equal((await save(other, version, [move(initial[1].id, '19:20')])).status, 409);
  pending(other);
});

test('a failed audit insert restores the full timeline and leaves no approval or notification', async () => {
  const uid = seed('Rollback', [
    ['IN', '11:00'],
    ['BREAK_START', '12:15'],
    ['BREAK_END', '12:45'],
  ]);
  const original = events(uid);
  const id = await submit(uid, 'BREAK_END', '12:38');
  const { version } = await review(id);
  db.exec(
    "CREATE TRIGGER fail_audit BEFORE INSERT ON punch_request_changes BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
  );
  try {
    const cookie = auth.COOKIE + '=' + auth.issueToken(db.prepare('SELECT * FROM users WHERE id=?').get(admin));
    const result = await fetch('http://127.0.0.1:' + server.address().port + '/' + id + '/review', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ version, punches: [move(original[2].id, '12:38')] }),
    });
    assert.equal(result.status, 500);
    pending(id);
    assert.deepEqual(events(uid), original);
    assert.equal(
      (await call('history')).rows.some((row) => row.id === id),
      false,
    );
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id=?').get(uid).n, 0);
  } finally {
    db.exec('DROP TRIGGER fail_audit');
  }
});

test('employee preflight is read only, identifies both duplicate breaks and out-of-order edits, and detects stale drafts', async () => {
  const uid = seed('Preview', [
    ['IN', '11:00'],
    ['BREAK_START', '14:25:05'],
    ['BREAK_END', '14:25:30'],
    ['BREAK_START', '14:26:01'],
    ['BREAK_END', '14:26:59'],
  ]);
  const old = events(uid);
  const draft = { day, operation: 'ADD', type: 'BREAK_START', time: '14:26' };
  const preview = (d, userId = uid) => call('preview?' + new URLSearchParams(d), undefined, userId);
  const total = () => db.prepare('SELECT total_changes() AS n').get().n;
  const prior = total();
  const match = await preview(draft);
  assert.match(match.warning, /14:26:01.*already recorded/);
  const edit = { ...draft, operation: 'EDIT', target_event_id: old[3].id, time: '13:58' };
  assert.match((await preview(edit)).warning, /after Break end at 14:25:30/);
  assert.equal((await preview(edit, admin)).status, 404);
  assert.equal((await preview({ ...edit, event_date: '2026-12-22' })).status, 400);
  assert.equal((await preview({ ...draft, operation: 'EDIT', target_event_id: old[1].id, time: '13:58' })).warning, '');
  assert.equal(total(), prior);
  assert.deepEqual(events(uid), old);
  db.prepare('UPDATE events SET ts=ts+1000 WHERE id=?').run(old[1].id);
  assert.equal((await call('', { ...draft, preview_version: match.version }, uid)).status, 409);
  const check = await preview(edit);
  const response = await call('', { ...edit, preview_version: check.version }, uid);
  assert.equal(response.status, 200);
  pending(response.request.id);
  assert.equal(events(uid).length, old.length);
});

test('a competing break end is explained and a valid overnight change passes preflight', async () => {
  const uid = seed('PreviewNight', [
    ['IN', '16:27'],
    ['BREAK_START', '18:25'],
    ['BREAK_END', '19:06'],
  ]);
  const preview = (params) =>
    call('preview?' + new URLSearchParams({ day, operation: 'ADD', ...params }), undefined, uid);
  assert.match((await preview({ type: 'BREAK_END', time: '18:38' })).warning, /19:06.*Correct a recorded punch/);
  const clean = await preview({ type: 'OUT', time: '02:00' });
  assert.equal(clean.warning, '');
  assert.equal(clean.date, next);
});
