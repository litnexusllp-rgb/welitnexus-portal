'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('approved leave edits and Short Day conversions respect permissions and recalculate payroll', async (t) => {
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
  const shortDays = require('../src/routes/shortDays');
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
  const request = (user, url, body, method = 'POST', routes = router, query = {}) =>
    new Promise((resolve, reject) => {
      const req = { method, url, baseUrl: '', body, query, user, adminConsole: user?.role === 'ADMIN' };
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
      routes.handle(req, res, (error) => reject(error || new Error('Route did not respond')));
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

  const convert = (actor, id, fields = {}) => request(actor, `/admin/convert-leave/${id}`, fields, 'POST', shortDays);
  assert.equal((await convert(null, regular)).status, 401);
  assert.equal((await convert(employee, regular)).status, 403);
  assert.equal((await convert(admin, pending)).status, 409);
  const multiDay = addLeave('2026-12-09', '2026-12-10');
  assert.equal((await convert(admin, multiDay)).status, 409);
  assert.equal(get(multiDay).status, 'APPROVED');
  const conflict = addLeave('2026-12-08');
  addLeave('2026-12-08', undefined, 'PENDING');
  assert.equal((await convert(admin, conflict)).status, 409);
  assert.equal(get(conflict).status, 'APPROVED');

  const payroll = () => buildSalaries(db, '2026-12', employee.id).rows[0];
  const previous = payroll();
  const converted = await convert(admin, regular, { user_id: coworker.id, date: '2026-12-11' });
  assert.equal(converted.status, 200);
  const { request: shortDay } = converted.body;
  assert.equal(shortDay.status, 'APPROVED');
  assert.equal(shortDay.date, '2026-12-07');
  assert.equal(shortDay.user_id, employee.id);
  assert.equal(shortDay.reason, get(regular).reason);
  assert.equal(shortDay.minutes, null);
  assert.equal(get(regular).status, 'CANCELLED');
  assert.match(get(regular).admin_note, /Converted to Short Day/);
  assert.equal(payroll().unpaid_leave_days, previous.unpaid_leave_days - 1);
  assert.equal(payroll().approved_short_day_count, previous.approved_short_day_count + 1);
  assert.equal((await convert(admin, regular)).status, 409);
  assert.ok(
    db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND title='Leave converted to Short Day'").get(employee.id),
  );

  await t.test('paid overrides charge the full paid duration to the leave allowance', async () => {
    addLeave('2026-11-16');
    const id = adminCorrection.body.leave.id;
    const day = '2026-11-30';
    const pay = (actor, leaveId, date, mode) => request(actor, `/${leaveId}/pay`, { day: date, mode });
    const november = () => buildSalaries(db, '2026-11', employee.id).rows[0];
    const before = november();
    assert.equal(before.unpaid_leave_days, 0.5);
    assert.equal((await pay(employee, id, day, 'PAID')).status, 403);
    assert.equal((await pay(admin, pending, '2026-12-03', 'PAID')).status, 409);
    assert.equal((await pay(admin, id, '2026-11-27', 'PAID')).status, 409);

    const paid = await pay(admin, id, day, 'PAID');
    assert.equal(paid.status, 200);
    assert.equal(paid.body.leave.paid_days, 1);
    assert.equal(paid.body.leave.date_lines[0].pay_override, 'PAID');
    assert.equal(paid.body.leave.date_lines[0].charged_days, 1);
    assert.equal(paid.body.balances.buckets.regular.taken, 2);
    assert.equal(paid.body.leave.deduction_estimate.total_paise, 0);
    assert.equal(november().unpaid_leave_days, 0);
    assert.notEqual(november().source_fingerprint, before.source_fingerprint);
    assert.match(get(id).admin_note, /AUTO → PAID by Admin/);

    const unpaid = await pay(admin, id, day, 'UNPAID');
    assert.equal(unpaid.body.leave.unpaid_days, 1);
    assert.equal(november().unpaid_leave_days, 1);
    assert.ok(november().deduction_lines[0].reasons.includes('ADMIN_UNPAID'));
    const automatic = await pay(admin, id, day, 'AUTO');
    assert.equal(automatic.body.leave.unpaid_days, 0.5);
    assert.equal(november().source_fingerprint, before.source_fingerprint);

    assert.equal((await pay(admin, multiDay, '2026-12-10', 'PAID')).status, 200);
    assert.equal((await edit(employee, multiDay, { kind: 'HALF' })).status, 403);
    const split = await request(admin, `/${multiDay}/half-day`, { day: '2026-12-09' });
    assert.equal(split.status, 200);
    assert.equal(
      split.body.leaves.find((leave) => leave.start_date === '2026-12-10').date_lines[0].pay_override,
      'PAID',
    );
    assert.equal(
      split.body.leaves.find((leave) => leave.start_date === '2026-12-09').date_lines[0].pay_override,
      undefined,
    );
  });

  await t.test('a worked weekend funds paid leave without a deduction or regular leave charge', async () => {
    const saturday = '2026-11-28';
    const sunday = '2026-11-29';
    const insert = db.prepare('INSERT INTO events(user_id,day,type,ts) VALUES(?,?,?,?)');
    for (const day of [saturday, sunday]) {
      insert.run(employee.id, day, 'IN', Date.parse(day + 'T10:00:00+05:30'));
      insert.run(employee.id, day, 'OUT', Date.parse(day + 'T17:00:00+05:30'));
    }
    const draft = {
      user_id: employee.id,
      start_date: '2026-12-15',
      kind: 'HALF',
      category: 'PAID_EXCEPTION',
      reason: 'Weekend work',
      work_date: saturday,
    };
    const mark = (fields) => request(admin, '/admin', { ...draft, ...fields });
    assert.equal((await mark({ work_date: '2026-11-21' })).status, 409);
    assert.equal((await mark({ user_id: coworker.id })).status, 409);
    const estimate = await request(admin, '/preview', draft);
    assert.equal(estimate.status, 200);
    assert.equal(estimate.body.leave.deduction_estimate.total_paise, 0);
    const recorded = await mark({});
    assert.equal(recorded.status, 200);
    assert.equal(recorded.body.leave.paid_days, 0.5);
    assert.equal(recorded.body.leave.date_lines[0].compensated_work_date, saturday);
    assert.deepEqual(recorded.body.leave.charges, []);
    assert.equal((await mark({ start_date: '2026-12-17', kind: 'FULL' })).status, 409);
    const second = await mark({ start_date: '2026-12-16' });
    assert.equal(second.status, 200);
    assert.equal((await edit(admin, recorded.body.leave.id, { kind: 'FULL' })).status, 409);

    const existing = addLeave('2026-12-02');
    const beforeAdjustment = payroll().deduction_paise;
    const linked = await request(admin, `/${existing}/pay`, { day: '2026-12-02', mode: 'PAID', work_date: sunday });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.leave.paid_days, 1);
    assert.equal(linked.body.leave.date_lines[0].compensated_work_date, sunday);
    assert.deepEqual(linked.body.leave.charges, []);
    assert.ok(payroll().deduction_paise < beforeAdjustment);
    const savedAgain = await request(admin, `/${existing}/pay`, { day: '2026-12-02', mode: 'PAID' });
    assert.equal(savedAgain.body.leave.date_lines[0].compensated_work_date, sunday);
    assert.equal((await mark({ start_date: '2026-12-17', work_date: sunday })).status, 409);
    assert.equal((await request(admin, `/${existing}/pay`, { day: '2026-12-02', mode: 'AUTO' })).status, 200);
    assert.equal((await mark({ start_date: '2026-12-17', kind: 'FULL', work_date: sunday })).status, 200);
  });

  await t.test(
    'leave balances reconcile charges, future reservations, and paid days outside the allowance',
    async () => {
      Settings.now = () => Date.parse('2026-12-04T18:00:00+05:30');
      const person = addUser('Balance', 'EMPLOYEE');
      const insert = db.prepare(
        `INSERT INTO leaves(user_id,start_date,end_date,kind,status,category,reason,days,created_ts,pay_overrides_json)
       VALUES(?,?,?,?,?,?,'Synthetic test',?,0,?)`,
      );
      const leave = (date, { end = date, kind = 'FULL', category = 'REGULAR', status = 'APPROVED', pay = null } = {}) =>
        Number(
          insert.run(person.id, date, end, kind, status, category, kind === 'HALF' ? 0.5 : 1, pay).lastInsertRowid,
        );
      leave('2026-11-07', { end: '2026-11-08' });
      leave('2026-11-24', { kind: 'HALF' });
      leave('2026-11-25', { kind: 'HALF' });
      const adjusted = leave('2026-11-30', { pay: '{"2026-11-30":"PAID"}' });
      const early = leave('2026-12-04', { kind: 'HALF' });
      leave('2026-12-21');
      leave('2026-12-22');
      leave('2026-12-28', { kind: 'HALF', category: 'FLEXI', status: 'PENDING' });

      const history = await request(admin, `/for/${person.id}`, undefined, 'GET', router, { month: '2026-12' });
      assert.equal(history.status, 200);
      const { balances, leaves } = history.body;
      assert.equal(balances.taken, 2);
      assert.equal(balances.upcoming, 1.5);
      assert.equal(balances.pending, 0.5);
      assert.equal(balances.available, 16);
      assert.equal(balances.paid_outside_balance, 0);
      assert.equal(balances.monthly_regular.taken, 0);
      assert.equal(balances.monthly_regular.upcoming, 1.5);
      assert.equal(balances.monthly_regular.available, 0);
      const adjustedLeave = leaves.find((item) => item.id === adjusted);
      assert.equal(adjustedLeave.paid_days, 1);
      assert.equal(adjustedLeave.date_lines[0].charged_days, 1);

      const { body: summary } = await request(admin, '/summary', undefined, 'GET');
      const teamRow = summary.rows.find((row) => row.id === person.id);
      assert.equal(teamRow.taken30, 2.5);
      assert.equal(teamRow.takenYear, 2.5);
      assert.equal(teamRow.balances.available, 16);

      const earlyPaid = await request(admin, `/${early}/pay`, { day: '2026-12-04', mode: 'PAID' });
      assert.equal(earlyPaid.body.leave.unpaid_days, 0);
      assert.equal(earlyPaid.body.leave.date_lines[0].charged_days, 0.5);
      assert.equal(earlyPaid.body.balances.monthly_regular.taken, 0.5);
      assert.equal(earlyPaid.body.balances.monthly_regular.upcoming, 1);
    },
  );
});
