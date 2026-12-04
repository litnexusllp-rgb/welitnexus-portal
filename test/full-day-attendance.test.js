'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('admins can confirm full-day attendance without punches and remove leave for just that date', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-full-day-attendance-'));
  process.env.DB_PATH = path.join(dir, 'synthetic.db');
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'synthetic-full-day-attendance';
  process.env.TZ_OFFICE = 'Asia/Kolkata';
  const { Settings } = require('luxon');
  const originalNow = Settings.now;
  Settings.now = () => Date.parse('2026-11-12T21:00:00+05:30');
  const { db } = require('../src/db');
  const attendance = require('../src/routes/attendance');
  const reports = require('../src/routes/reports');
  const kpi = require('../src/routes/kpi');
  const { flagAbsences } = require('../src/autoAbsence');
  const { buildSalaries } = require('../src/salaries');
  const { saveSalary } = require('../src/salaryDeduction');
  t.after(() => {
    Settings.now = originalNow;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const createUser = (name, role) => ({
    id: Number(
      db
        .prepare(
          "INSERT INTO users(name,email,password_hash,role,join_date,created_ts) VALUES(?,?,'synthetic',?,'2026-11-01',0)",
        )
        .run(name, name + '@example.test', role).lastInsertRowid,
    ),
    name,
    role,
  });
  const admin = createUser('Admin', 'ADMIN');
  const employee = createUser('Employee', 'EMPLOYEE');
  const addLeave = (start, end, status) =>
    Number(
      db
        .prepare(
          `INSERT INTO leaves(user_id,start_date,end_date,kind,status,reason,days,created_ts)
     VALUES(?,?,?,'FULL',?,'Synthetic absence',?,0)`,
        )
        .run(employee.id, start, end, status, start === end ? 1 : 3).lastInsertRowid,
    );
  const leave = (id) => db.prepare('SELECT * FROM leaves WHERE id=?').get(id);
  const post = (actor, day, replace_leave = false) =>
    call(attendance, actor, '/admin/full-day', { user_id: employee.id, day, replace_leave });
  const query = (routes, actor, url, fields) => call(routes, actor, url, undefined, fields);
  const day = '2026-11-10';
  const report = () => query(reports, employee, '/my-attendance', { start: day, end: day });
  const salary = () => buildSalaries(db, '2026-11', employee.id).rows[0];
  saveSalary(employee.id, { monthly_gross: '30000', effective_from: '2026-11-01' }, admin.id);
  const event = db.prepare('INSERT INTO events(user_id,type,ts,day) VALUES(?,?,?,?)');
  event.run(employee.id, 'IN', Date.parse('2026-11-06T16:00:00+05:30'), '2026-11-06');
  event.run(employee.id, 'OUT', Date.parse('2026-11-06T23:00:00+05:30'), '2026-11-06');

  const covering = addLeave('2026-11-09', '2026-11-11', 'APPROVED');
  assert.equal((await report()).body.rows[0].status, 'LEAVE');
  assert.equal(salary().unpaid_leave_days, 3);
  assert.equal((await post(null, day, true)).status, 401);
  assert.equal((await post(employee, day, true)).status, 403);
  assert.equal((await post(admin, '2026-11-13', true)).status, 409);
  assert.equal((await post(admin, '2026-11-07', true)).status, 409);
  assert.equal((await post(admin, day)).status, 409);
  const editData = (await query(attendance, admin, '/admin/day', { user_id: employee.id, day })).body;
  assert.equal(editData.coveringLeave, true);
  assert.equal(editData.canMarkFullDay, true);

  assert.equal((await post(admin, day, true)).status, 200);
  assert.equal((await post(admin, day, true)).status, 200);
  assert.equal(leave(covering).status, 'CANCELLED');
  assert.match(leave(covering).admin_note, /Marked present by Admin for 2026-11-10/);
  assert.deepEqual(
    db.prepare("SELECT start_date,end_date,status FROM leaves WHERE status='APPROVED' ORDER BY start_date").all(),
    [
      { start_date: '2026-11-09', end_date: '2026-11-09', status: 'APPROVED' },
      { start_date: '2026-11-11', end_date: '2026-11-11', status: 'APPROVED' },
    ],
  );
  assert.equal(salary().unpaid_leave_days, 2);
  const corrected = (await report()).body;
  assert.equal(corrected.totals.present, 1);
  assert.equal(corrected.rows[0].status, 'PRESENT');
  assert.equal(corrected.rows[0].fullDayOverride, true);
  assert.equal(corrected.rows[0].firstIn, null);
  assert.equal(corrected.rows[0].workedMinutes, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events WHERE day=?').get(day).n, 0);
  const register = (await query(reports, admin, '/register', { month: '2026-11' })).body;
  assert.equal(register.users.find((row) => row.id === employee.id).cells[day], 'PRESENT');
  const performance = (await query(kpi, employee, '/me', { month: '2026-11' })).body.rows[0];
  assert.equal(performance.daysPresent, 2);
  assert.equal(performance.hoursWorked, 7);
  assert.equal(flagAbsences(day), 0);

  const today = '2026-11-12';
  const pending = addLeave(today, today, 'PENDING');
  assert.equal((await post(admin, today, true)).status, 200);
  assert.equal(leave(pending).status, 'CANCELLED');
  const dashboard = (await query(attendance, admin, '/today', {})).body.people.find(
    (person) => person.id === employee.id,
  );
  assert.equal(dashboard.fullDay, true);
  assert.equal(dashboard.late, false);
});

function call(router, user, url, body, query = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      user,
      url,
      method: body ? 'POST' : 'GET',
      baseUrl: '',
      body,
      query,
      adminConsole: user?.role === 'ADMIN',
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
