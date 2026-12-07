'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('admins can record and correct actual salary payments for the selected month', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-salary-payments-'));
  process.env.DB_PATH = path.join(dir, 'synthetic.db');
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'synthetic-salary-payments';
  process.env.TZ_OFFICE = 'Asia/Kolkata';
  const { Settings } = require('luxon');
  const originalNow = Settings.now;
  Settings.now = () => Date.parse('2026-12-08T00:05:00+05:30');
  const { db } = require('../src/db');
  const { saveSalary } = require('../src/salaryDeduction');
  const auth = require('../src/auth');
  const add = (name, role, joined) =>
    Number(
      db
        .prepare("INSERT INTO users(name,email,password_hash,role,join_date,created_ts) VALUES(?,?,'x',?,?,0)")
        .run(name, `${name}@example.test`, role, joined).lastInsertRowid,
    );
  const admin = add('Admin', 'ADMIN', '2026-01-01');
  const otherAdmin = add('Other-admin', 'ADMIN', '2026-01-01');
  const employee = add('Employee', 'EMPLOYEE', '2026-01-01');
  const otherEmployee = add('New-employee', 'EMPLOYEE', '2026-12-01');
  saveSalary(employee, { monthly_gross: '30000', effective_from: '2026-01-01' }, admin);

  const app = require('express')();
  app.use(require('express').json(), require('cookie-parser')(), auth.loadUser);
  app.use('/api/salaries', require('../src/requestValidation').validateRequest, require('../src/routes/salaries'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    Settings.now = originalNow;
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (actor, suffix, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/salaries${suffix}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(actor
          ? { cookie: `${auth.COOKIE}=${auth.issueToken(db.prepare('SELECT * FROM users WHERE id=?').get(actor))}` }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  const endpoint = `/${employee}/payment`;
  const entry = { month: '2026-11', paid_on: '2026-12-08', amount: '29500.25', expected_revision: 0 };
  const november = '?month=2026-11';
  const before = (await request(admin, november)).body;
  assert.equal(before.rows[0].payment, null);
  assert.equal((await request(null, endpoint, entry)).status, 401);
  assert.equal((await request(employee, endpoint, entry)).status, 403);
  assert.equal((await request(admin, `/${otherEmployee}/payment`, entry)).status, 404);
  assert.equal((await request(admin, `/${otherAdmin}/payment`, entry)).status, 404);
  for (const invalid of [
    { month: null },
    { expected_revision: -1 },
    { paid_on: '2026-11-31' },
    { paid_on: '2026-12-09' },
    { amount: '195.001' },
    { amount: '0' },
  ]) {
    assert.equal((await request(admin, endpoint, { ...entry, ...invalid })).status, 400);
  }

  const saved = await request(admin, endpoint, entry);
  assert.deepEqual(saved, {
    status: 200,
    body: { payment: { paid_on: '2026-12-08', amount_paise: 2950025, revision: 1 } },
  });
  assert.deepEqual(await request(admin, endpoint, entry), saved);
  assert.equal((await request(otherAdmin, endpoint, { ...entry, amount: '29600' })).status, 409);
  const corrected = await request(otherAdmin, endpoint, { ...entry, amount: '29600', expected_revision: 1 });
  assert.equal(corrected.body.payment.revision, 2);
  assert.deepEqual(
    db.prepare('SELECT revision, recorded_by, amount_paise FROM salary_month_payments ORDER BY revision').all(),
    [
      { revision: 1, recorded_by: admin, amount_paise: 2950025 },
      { revision: 2, recorded_by: otherAdmin, amount_paise: 2960000 },
    ],
  );

  const after = (await request(admin, november)).body;
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.rows[0], { ...before.rows[0], payment: corrected.body.payment });
  const december = (await request(admin, '?month=2026-12')).body;
  assert.equal(december.rows.find((row) => row.id === employee).payment, null);
  const own = (await request(employee, '/mine' + november)).body;
  assert.equal(Object.hasOwn(own.rows[0], 'payment'), false);

  const context = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/salaries.js'), 'utf8'), context);
  const { reportHtml, csv } = context.window.Salaries;
  assert.match(reportHtml(after), /Edit payment/);
  assert.match(reportHtml(after), /8 Dec 2026/);
  assert.match(csv(after), /"Date paid","Amount paid INR"\r\n/);
  assert.match(csv(after), /"2026-12-08","29600\.00"$/);
  assert.doesNotMatch(csv(own), /Amount paid INR/);
  assert.doesNotMatch(reportHtml(own, { readOnly: true }), /Edit payment/);
});
