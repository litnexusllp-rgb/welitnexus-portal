'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('approved leave edits enforce the office-date deadline and recalculate payroll', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-approved-leave-edit-'));
  process.env.DB_PATH = path.join(dir, 'synthetic.db');
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'synthetic-approved-leave-edit';
  process.env.TZ_OFFICE = 'Asia/Kolkata';
  const { Settings } = require('luxon');
  const originalNow = Settings.now;
  Settings.now = () => Date.parse('2026-12-01T23:59:59+05:30');

  const { db } = require('../src/db');
  const router = require('../src/routes/leaves');
  const { buildSalaries } = require('../src/salaries');
  const { saveSalary } = require('../src/salaryDeduction');
  t.after(() => {
    Settings.now = originalNow;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addUser = (name, role) => {
    const { lastInsertRowid } = db
      .prepare(
        "INSERT INTO users(name,email,password_hash,role,join_date,created_ts) VALUES(?,?,'synthetic',?,'2026-01-01',0)",
      )
      .run(name, name + '@example.test', role);
    return { id: Number(lastInsertRowid), name, role };
  };
  const employee = addUser('Employee', 'EMPLOYEE');
  const coworker = addUser('Coworker', 'EMPLOYEE');
  const admin = addUser('Admin', 'ADMIN');
  saveSalary(employee.id, { monthly_gross: '30000', effective_from: '2026-01-01' }, admin.id);

  const addLeave = (start, end = start, status = 'APPROVED', category = 'REGULAR') =>
    Number(
      db
        .prepare(
          `INSERT INTO leaves(user_id,start_date,end_date,kind,status,category,reason,days,created_ts,decided_by,decided_ts)
     VALUES(?,?,?,'FULL',?,?,'Original',1,0,?,1)`,
        )
        .run(employee.id, start, end, status, category, admin.id).lastInsertRowid,
    );
  const get = (id) => db.prepare('SELECT * FROM leaves WHERE id=?').get(id);
  const request = (user, url, body, method = 'POST') =>
    new Promise((resolve, reject) => {
      const req = { method, url, baseUrl: '', body, query: {}, user, adminConsole: user?.role === 'ADMIN' };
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

  const original = addLeave('2026-11-27', '2026-11-30');
  const pending = addLeave('2026-12-03', undefined, 'PENDING');
  const paidException = addLeave('2026-12-04', undefined, 'APPROVED', 'PAID_EXCEPTION');
  const regular = addLeave('2026-12-07');
  const edit = (actor, id, fields, preview = false) =>
    request(actor, `/${id}/edit${preview ? '/preview' : ''}`, fields);
  const history = async () => (await request(employee, '/mine', undefined, 'GET')).body.leaves;

  assert.equal((await history()).find((leave) => leave.id === original).employee_edit_through, '2026-12-01');
  assert.equal((await history()).find((leave) => leave.id === original).employee_can_edit, true);
  assert.equal((await edit(null, original, {})).status, 401);
  assert.equal((await edit(coworker, original, {}, true)).status, 404);
  assert.equal((await edit(coworker, original, {})).status, 404);
  assert.equal((await edit(employee, pending, { reason: 'Changed' })).status, 409);
  assert.equal((await edit(employee, original, { start_date: '2026-11-26' })).status, 403);
  assert.equal((await edit(employee, original, { end_date: '2026-12-03' })).status, 409);
  assert.equal((await edit(employee, regular, { category: 'PAID_EXCEPTION' })).status, 403);
  assert.equal((await edit(employee, paidException, { kind: 'HALF' })).status, 403);
  assert.equal((await edit(employee, paidException, { reason: 'Updated reason' })).status, 200);

  const correction = { start_date: '2026-11-30', kind: 'HALF', reason: 'Returned after lunch' };
  const preview = await edit(employee, original, correction, true);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.leave.paid_days, 0.5);
  assert.equal(get(original).status, 'APPROVED');
  const saved = await edit(employee, original, correction);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.leave.status, 'APPROVED');
  assert.equal(saved.body.leave.paid_days, preview.body.leave.paid_days);
  assert.equal(saved.body.leave.decided_by, admin.id);
  assert.equal(get(original).status, 'CANCELLED');
  assert.match(get(original).admin_note, /Edited by Employee/);
  assert.equal((await edit(employee, original, correction)).status, 409);
  assert.equal(buildSalaries(db, '2026-11', employee.id).rows[0].paid_leave_days, 0.5);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND title='Approved leave updated'").get(admin.id));

  Settings.now = () => Date.parse('2026-12-02T00:00:00+05:30');
  const revised = saved.body.leave.id;
  assert.equal((await history()).find((leave) => leave.id === revised).employee_can_edit, false);
  assert.equal((await edit(employee, revised, {}, true)).status, 403);
  assert.equal((await edit(employee, revised, { start_date: '2026-12-08' })).status, 403);
  const adminCorrection = await edit(admin, revised, { kind: 'FULL' });
  assert.equal(adminCorrection.status, 200);
  assert.equal(adminCorrection.body.leave.paid_days, 1);
  assert.ok(
    db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND title='Approved leave updated'").get(employee.id),
  );
});
