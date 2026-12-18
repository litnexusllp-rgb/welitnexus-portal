'use strict';

// SQLite persistence for the WeLitNexus portal.
// One file on disk (better-sqlite3, same engine as the Slack attendance bot).
// Tables: users, events, leaves, holidays, tasks.

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.resolve(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'portal.db'));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
// Explicit lock wait; better-sqlite3 also defaults to five seconds.
db.pragma('busy_timeout = 5000');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON'); // enforce the FK constraints declared below

try {
  db.exec('BEGIN IMMEDIATE');
  db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  email         TEXT    NOT NULL UNIQUE,
  password_hash TEXT    NOT NULL,
  emp_code      TEXT    DEFAULT '',       -- employee code / ID (optional, unique if set)
  role          TEXT    NOT NULL DEFAULT 'EMPLOYEE',   -- ADMIN | EMPLOYEE
  department    TEXT    DEFAULT '',
  title         TEXT    DEFAULT '',
  phone         TEXT    DEFAULT '',
  leave_balance REAL    NOT NULL DEFAULT 20,
  active        INTEGER NOT NULL DEFAULT 1,
  created_ts    INTEGER NOT NULL
);

-- Punch log: one row per clock action, mirrors the Slack bot's event model.
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type    TEXT    NOT NULL,            -- IN | OUT | BREAK_START | BREAK_END
  ts      INTEGER NOT NULL,            -- epoch milliseconds
  day     TEXT    NOT NULL,            -- yyyy-LL-dd in office timezone
  note    TEXT    DEFAULT '',
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_events_user_day ON events(user_id, day);
CREATE INDEX IF NOT EXISTS idx_events_day      ON events(day);

CREATE TABLE IF NOT EXISTS work_time_sessions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at        INTEGER NOT NULL,
  last_seen_at      INTEGER NOT NULL,
  ended_at          INTEGER,
  stop_reason       TEXT,
  CHECK (last_seen_at >= started_at),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_time_open ON work_time_sessions(user_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_time_user_history ON work_time_sessions(user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS event_break_details (
  event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  break_type TEXT NOT NULL CHECK(break_type IN ('REGULAR','OTHER','COMPANY_APPROVED')),
  break_reason TEXT,
  CHECK (
    (break_type = 'OTHER' AND break_reason IS NOT NULL AND length(trim(break_reason)) BETWEEN 1 AND 200)
    OR (break_type <> 'OTHER' AND break_reason IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS attendance_slack_alerts (
  event_id INTEGER PRIMARY KEY,
  employee_name TEXT NOT NULL,
  type TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  next_ts INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','SENDING','SENT','REVIEW')),
  slack_ts TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_attendance_slack_ready ON attendance_slack_alerts(status,next_ts,event_id);

-- Admin punctuality exceptions. Punches remain unchanged for auditability; this
-- only allows an admin to treat a late clock-in as a normal/on-time day.
CREATE TABLE IF NOT EXISTS attendance_day_overrides (
  user_id     INTEGER NOT NULL,
  day         TEXT    NOT NULL,
  ignore_late INTEGER NOT NULL DEFAULT 0 CHECK(ignore_late IN (0,1)),
  updated_by  INTEGER,
  updated_ts  INTEGER NOT NULL,
  PRIMARY KEY (user_id, day),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (updated_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_attendance_overrides_day ON attendance_day_overrides(day);

CREATE TABLE IF NOT EXISTS late_explanations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,
  reason TEXT NOT NULL,
  minutes_late INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','RESOLVED')),
  resolution TEXT,
  created_ts INTEGER NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_ts INTEGER,
  UNIQUE(user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_late_explanations_pending ON late_explanations(status, day);

-- Separate requests from employee-authored explanations so generated prompts
-- are never presented as an employee's comments or submitted for approval.
CREATE TABLE IF NOT EXISTS late_explanation_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  first_in INTEGER NOT NULL,
  expected_start INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  minutes_late INTEGER NOT NULL,
  processed_ts INTEGER,
  processed_by INTEGER REFERENCES users(id),
  resolution TEXT,
  UNIQUE(user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_late_request_day ON late_explanation_requests(day, user_id);

CREATE TABLE IF NOT EXISTS leaves (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  start_date  TEXT    NOT NULL,        -- yyyy-LL-dd
  end_date    TEXT    NOT NULL,        -- yyyy-LL-dd
  kind        TEXT    NOT NULL DEFAULT 'FULL',   -- FULL | HALF
  reason      TEXT    DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED | CANCELLED
  days        REAL    NOT NULL DEFAULT 1,
  decided_by  INTEGER,
  decided_ts  INTEGER,
  admin_note  TEXT    DEFAULT '',
  created_ts  INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_leaves_user   ON leaves(user_id);
CREATE INDEX IF NOT EXISTS idx_leaves_status ON leaves(status);

CREATE TABLE IF NOT EXISTS holidays (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  date        TEXT    NOT NULL UNIQUE, -- yyyy-LL-dd
  name        TEXT    NOT NULL,
  type        TEXT    DEFAULT 'PUBLIC', -- PUBLIC | OPTIONAL | COMPANY
  created_by  INTEGER,
  created_ts  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_holidays_date ON holidays(date);

-- Weekend dates the firm treats as working (e.g. the 1st Saturday). Overrides
-- the default Sat/Sun = weekend rule in attendance reports.
CREATE TABLE IF NOT EXISTS working_days (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  date        TEXT    NOT NULL UNIQUE, -- yyyy-LL-dd
  note        TEXT    DEFAULT '',
  created_by  INTEGER,
  created_ts  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_working_days_date ON working_days(date);

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  description   TEXT    DEFAULT '',
  assignee_id   INTEGER NOT NULL,
  assigned_by   INTEGER NOT NULL,
  priority      TEXT    NOT NULL DEFAULT 'MEDIUM', -- LOW | MEDIUM | HIGH
  status        TEXT    NOT NULL DEFAULT 'TODO',   -- TODO | IN_PROGRESS | DONE
  due_date      TEXT    DEFAULT '',
  client_id     INTEGER,                -- optional: which client this is for
  recurring_id  INTEGER,                -- set if auto-generated from a schedule
  created_ts    INTEGER NOT NULL,
  updated_ts    INTEGER NOT NULL,
  FOREIGN KEY (assignee_id) REFERENCES users(id),
  FOREIGN KEY (assigned_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status   ON tasks(status);

-- The firm's client list — a permanent client database.
CREATE TABLE IF NOT EXISTS clients (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  code          TEXT    DEFAULT '',      -- short code / acronym
  business_type TEXT    DEFAULT '',      -- free text: what kind of business
  stage         TEXT    NOT NULL DEFAULT 'PROSPECT', -- PROSPECT | INTERVIEWED | SIGNED
  notes         TEXT    DEFAULT '',
  approval      TEXT    NOT NULL DEFAULT 'APPROVED', -- APPROVED | PENDING | REJECTED
  created_by    INTEGER,                 -- who proposed/created it
  parent_id     INTEGER,                 -- a sub-client/file under a parent client
  active        INTEGER NOT NULL DEFAULT 1,
  created_ts    INTEGER NOT NULL
);

-- Recurring task templates (e.g. "Monthly bookkeeping for Client X").
-- A generator turns these into real tasks each period.
CREATE TABLE IF NOT EXISTS recurring_tasks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  title        TEXT    NOT NULL,
  description  TEXT    DEFAULT '',
  client_id    INTEGER,
  assignee_id  INTEGER NOT NULL,
  priority     TEXT    NOT NULL DEFAULT 'MEDIUM',
  frequency    TEXT    NOT NULL DEFAULT 'MONTHLY', -- WEEKLY | MONTHLY | QUARTERLY | YEARLY
  step         INTEGER NOT NULL DEFAULT 1,         -- every N periods
  lead_days    INTEGER NOT NULL DEFAULT 7,         -- create the task this many days before due
  next_due     TEXT    NOT NULL,                   -- yyyy-LL-dd of the next instance to create
  active       INTEGER NOT NULL DEFAULT 1,
  created_by   INTEGER NOT NULL,
  created_ts   INTEGER NOT NULL,
  last_run_ts  INTEGER,
  FOREIGN KEY (assignee_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_recurring_active ON recurring_tasks(active);

-- Self-reported wins. Employees log achievements (daily/weekly/monthly);
-- admins review and award points, which feed the monthly KPI/bonus report.
CREATE TABLE IF NOT EXISTS achievements (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  date        TEXT    NOT NULL,            -- yyyy-LL-dd the achievement is for
  title       TEXT    NOT NULL,
  description TEXT    DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'PENDING', -- PENDING | ACKNOWLEDGED | DECLINED
  points      INTEGER NOT NULL DEFAULT 0,         -- awarded by admin on review
  reviewed_by INTEGER,
  reviewed_ts INTEGER,
  created_ts  INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_achievements_user ON achievements(user_id);
CREATE INDEX IF NOT EXISTS idx_achievements_date ON achievements(date);

-- Per-task checklist. A task can't be marked DONE until every item is ticked.
CREATE TABLE IF NOT EXISTS task_checklist (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id  INTEGER NOT NULL,
  text     TEXT    NOT NULL,
  done     INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_checklist_task ON task_checklist(task_id);

-- In-app notifications: one row per user per event (leave decided, task
-- assigned, punch-request decided, new announcement, etc.).
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,          -- who should see it
  type       TEXT    NOT NULL,          -- LEAVE | TASK | PUNCH | ANNOUNCEMENT | GENERAL
  title      TEXT    NOT NULL,
  body       TEXT    DEFAULT '',
  link_view  TEXT    DEFAULT '',        -- which portal view to open when clicked
  read       INTEGER NOT NULL DEFAULT 0,
  created_ts INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read);

-- Employee-submitted attendance corrections ("fix my punch"). An admin
-- approves an addition or a correction to an identified punch, or rejects.
CREATE TABLE IF NOT EXISTS punch_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  day         TEXT    NOT NULL,         -- attendance day (yyyy-LL-dd)
  type        TEXT    NOT NULL,         -- IN | OUT | BREAK_START | BREAK_END
  time        TEXT    NOT NULL,         -- HH:mm (office zone)
  reason      TEXT    DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
  decided_by  INTEGER,
  decided_ts  INTEGER,
  admin_note  TEXT    DEFAULT '',
  created_ts  INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_punch_requests_status ON punch_requests(status);
CREATE INDEX IF NOT EXISTS idx_punch_requests_user ON punch_requests(user_id);

-- Company notice board. Admins post; everyone reads.
CREATE TABLE IF NOT EXISTS announcements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT    NOT NULL,
  body       TEXT    DEFAULT '',
  pinned     INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_ts INTEGER NOT NULL,
  FOREIGN KEY (created_by) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_announcements_ts ON announcements(created_ts);

-- "I've done it" ticks for recurring reminders (e.g. the Friday checklist), so
-- the popup stops for the rest of that day — per user, per day, across devices.
CREATE TABLE IF NOT EXISTS reminder_acks (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL,
  kind     TEXT    NOT NULL,          -- FRIDAY
  day      TEXT    NOT NULL,          -- attendance day, yyyy-LL-dd
  item     TEXT    NOT NULL DEFAULT '', -- '' = whole checklist, else an item key
  acked_ts INTEGER NOT NULL,
  UNIQUE(user_id, kind, day, item),
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_reminder_acks_user ON reminder_acks(user_id, day);
`);

  // --- Lightweight migrations for databases created before these columns existed.
  require('./schemaMigrations').applyColumnMigrations(db, [
    `ALTER TABLE tasks ADD COLUMN client_id INTEGER`,
    `ALTER TABLE tasks ADD COLUMN recurring_id INTEGER`,
    `ALTER TABLE users ADD COLUMN emp_code TEXT DEFAULT ''`,
    `ALTER TABLE recurring_tasks ADD COLUMN checklist_json TEXT DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN business_type TEXT DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN stage TEXT NOT NULL DEFAULT 'PROSPECT'`,
    `ALTER TABLE clients ADD COLUMN approval TEXT NOT NULL DEFAULT 'APPROVED'`,
    `ALTER TABLE clients ADD COLUMN created_by INTEGER`,
    `ALTER TABLE clients ADD COLUMN parent_id INTEGER`,
    `ALTER TABLE clients ADD COLUMN billing_address TEXT DEFAULT ''`,
    `ALTER TABLE events ADD COLUMN device TEXT DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN email TEXT DEFAULT ''`,
    `ALTER TABLE tasks ADD COLUMN sort_order INTEGER`,
    `ALTER TABLE users ADD COLUMN shift_start TEXT DEFAULT ''`, // HH:mm expected clock-in (per employee); blank = firm default
    `ALTER TABLE users ADD COLUMN join_date TEXT DEFAULT ''`, // yyyy-mm-dd actual date of joining (for the seniority directory)
    `ALTER TABLE users ADD COLUMN exit_date TEXT DEFAULT ''`, // yyyy-mm-dd last working day (blank = still employed)
    `ALTER TABLE users ADD COLUMN birthday TEXT DEFAULT ''`, // yyyy-mm-dd; only day+month are ever shown
    `ALTER TABLE users ADD COLUMN asana_email TEXT DEFAULT ''`, // override for matching this person in Asana
    `ALTER TABLE holidays ADD COLUMN duration TEXT NOT NULL DEFAULT 'FULL' CHECK(duration IN ('FULL','HALF'))`,
    `ALTER TABLE leaves ADD COLUMN pay_overrides_json TEXT`,
  ]);
  // Index on the (possibly just-added) client_id column.
  // Security migration: unexpected failures must stop startup, not silently skip revocation.
  if (!db.pragma('table_info(users)').some((c) => c.name === 'session_version')) {
    db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS revoke_user_sessions
AFTER UPDATE OF password_hash, role, email, active ON users
WHEN OLD.password_hash IS NOT NEW.password_hash OR OLD.role IS NOT NEW.role
  OR OLD.email IS NOT NEW.email OR OLD.active IS NOT NEW.active
BEGIN
  UPDATE users SET session_version = session_version + 1 WHERE id = NEW.id;
END;`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_client ON tasks(client_id)`);

  // Additive correction migration. NULL operation identifies older requests.
  // Retain event IDs in requests/audits if an admin later deletes the punch.
  db.transaction(() => {
    const columns = new Set(db.pragma('table_info(punch_requests)').map((c) => c.name));
    for (const [name, type] of [
      ['operation', 'TEXT'],
      ['target_event_id', 'INTEGER'],
      ['original_event', 'TEXT'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE punch_requests ADD COLUMN ${name} ${type}`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS punch_request_changes (
    request_id INTEGER PRIMARY KEY REFERENCES punch_requests(id),
    event_id INTEGER NOT NULL,
    before_json TEXT,
    after_json TEXT NOT NULL,
    changed_by INTEGER NOT NULL REFERENCES users(id),
    changed_ts INTEGER NOT NULL
  )`);
  })();

  // Full timelines include removed events and their cascading break details.
  db.exec(`CREATE TABLE IF NOT EXISTS punch_review_history (
    request_id INTEGER PRIMARY KEY REFERENCES punch_requests(id),
    timezone TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL
  )`);

  // Attendance days are persisted session ownership, not recomputed timestamp buckets.
  // Never re-bucket historical punches at boot (especially across cutover/zone changes).
  for (const [name, sql] of [
    ['attendance_timezone', "TEXT NOT NULL DEFAULT ''"],
    ['attendance_cutover', 'INTEGER DEFAULT NULL'],
  ]) {
    if (!db.pragma('table_info(users)').some((c) => c.name === name))
      db.exec(`ALTER TABLE users ADD COLUMN ${name} ${sql}`);
  }
  if (!db.pragma('table_info(punch_requests)').some((c) => c.name === 'requested_ts')) {
    db.exec('ALTER TABLE punch_requests ADD COLUMN requested_ts INTEGER');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS attendance_day_settings (
  user_id INTEGER NOT NULL REFERENCES users(id), day TEXT NOT NULL,
  timezone TEXT NOT NULL, cutover INTEGER NOT NULL, shift_start TEXT NOT NULL,
  PRIMARY KEY(user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_events_user_latest ON events(user_id, ts DESC, id DESC);`);

  // Bonus payments are private admin records; voids retain the original audit trail.
  db.exec(`CREATE TABLE IF NOT EXISTS bonuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,
  paid_on TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_ts INTEGER NOT NULL,
  voided_by INTEGER REFERENCES users(id),
  voided_ts INTEGER,
  void_reason TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bonus_employee_month ON bonuses(user_id, month) WHERE voided_ts IS NULL;
CREATE INDEX IF NOT EXISTS idx_bonus_month ON bonuses(month);`);

  // Leave categories are separate from FULL/HALF duration. Legacy requests retain
  // their original dates/status/reason and use the regular pool unless reviewed.
  if (!db.pragma('table_info(attendance_day_overrides)').some((c) => c.name === 'full_day')) {
    db.exec(
      'ALTER TABLE attendance_day_overrides ADD COLUMN full_day INTEGER NOT NULL DEFAULT 0 CHECK(full_day IN (0,1))',
    );
  }
  if (!db.pragma('table_info(leaves)').some((c) => c.name === 'category')) {
    db.exec("ALTER TABLE leaves ADD COLUMN category TEXT NOT NULL DEFAULT 'REGULAR'");
  }
  if (!db.pragma('table_info(leaves)').some((c) => c.name === 'emergency_type')) {
    db.exec(
      "ALTER TABLE leaves ADD COLUMN emergency_type TEXT NOT NULL DEFAULT 'NONE' CHECK(emergency_type IN ('NONE','HEALTH','OTHER'))",
    );
  }
  const legacyShortDays = db.pragma('table_info(short_day_requests)').some((c) => c.name === 'start_time' && c.notnull);
  const shortDaySequence = legacyShortDays
    ? db.prepare("SELECT seq FROM sqlite_sequence WHERE name='short_day_requests'").get()?.seq
    : null;
  if (legacyShortDays) db.exec('ALTER TABLE short_day_requests RENAME TO short_day_requests_legacy');
  db.exec(`CREATE TABLE IF NOT EXISTS short_day_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  start_time TEXT,
  timezone TEXT NOT NULL,
  start_ts INTEGER,
  minutes INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  created_ts INTEGER NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_ts INTEGER,
  admin_note TEXT NOT NULL DEFAULT '',
  CHECK (
    (start_time IS NOT NULL AND start_ts IS NOT NULL AND minutes IS NOT NULL AND minutes BETWEEN 1 AND 120)
    OR (start_time IS NULL AND start_ts IS NULL AND minutes IS NULL AND status='APPROVED' AND decided_by IS NOT NULL)
  )
);`);
  if (legacyShortDays) {
    const columns =
      'id,user_id,date,start_time,timezone,start_ts,minutes,reason,status,created_ts,decided_by,decided_ts,admin_note';
    db.exec(`INSERT INTO short_day_requests (${columns}) SELECT ${columns} FROM short_day_requests_legacy;
    DROP TABLE short_day_requests_legacy;`);
    if (shortDaySequence) {
      const updated = db
        .prepare("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='short_day_requests'")
        .run(shortDaySequence);
      if (!updated.changes)
        db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('short_day_requests',?)").run(shortDaySequence);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_short_day_employee_date ON short_day_requests(user_id,date)');
  db.exec(`CREATE TABLE IF NOT EXISTS leave_balance_resets (
  user_id INTEGER NOT NULL REFERENCES users(id),
  period_start TEXT NOT NULL,
  previous_balance REAL NOT NULL,
  entitlement_json TEXT NOT NULL,
  recorded_ts INTEGER NOT NULL,
  PRIMARY KEY(user_id, period_start)
);`);

  // Salary data is intentionally separate from users, whose rows are returned by
  // authentication, directory and attendance endpoints. Amounts are integer paise.
  db.exec(`CREATE TABLE IF NOT EXISTS employee_salary_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  effective_from TEXT NOT NULL,
  monthly_gross_paise INTEGER NOT NULL CHECK(monthly_gross_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR' CHECK(currency = 'INR'),
  updated_by INTEGER NOT NULL REFERENCES users(id),
  updated_ts INTEGER NOT NULL,
  UNIQUE(user_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_salary_user_effective ON employee_salary_rates(user_id, effective_from);
CREATE TABLE IF NOT EXISTS salary_rate_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  effective_from TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_ts INTEGER NOT NULL
);`);
  if (!db.pragma('table_info(leaves)').some((c) => c.name === 'deduction_quote_json')) {
    db.exec('ALTER TABLE leaves ADD COLUMN deduction_quote_json TEXT');
  }

  // Monthly review confirmations are separate from salary rates and payments.
  db.exec(`CREATE TABLE IF NOT EXISTS salary_month_reviews (
  user_id INTEGER NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK(amount_paise >= 0),
  note TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  input_snapshot_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  reviewed_by INTEGER NOT NULL REFERENCES users(id),
  reviewed_ts INTEGER NOT NULL,
  reopened_by INTEGER REFERENCES users(id),
  reopened_ts INTEGER,
  PRIMARY KEY(user_id,month)
);
CREATE TABLE IF NOT EXISTS salary_month_review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_ts INTEGER NOT NULL
);`);

  // Each revision preserves the amount, date and admin who recorded it.
  db.exec(`CREATE TABLE IF NOT EXISTS salary_month_payments (
  month TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  revision INTEGER NOT NULL CHECK(revision > 0),
  paid_on TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  recorded_ts INTEGER NOT NULL,
  PRIMARY KEY(month, user_id, revision)
);`);

  if (!db.pragma('table_info(achievements)').some((c) => c.name === 'category'))
    db.exec("ALTER TABLE achievements ADD COLUMN category TEXT NOT NULL DEFAULT 'OTHER'");

  // Keep the labels that were shown when the session began, even after renames or deletions.
  const workTimeColumns = new Set(db.pragma('table_info(work_time_sessions)').map((column) => column.name));
  for (const [name, definition] of [
    ['client_id', 'INTEGER REFERENCES clients(id) ON DELETE SET NULL'],
    ['task_id', 'INTEGER REFERENCES tasks(id) ON DELETE SET NULL'],
    ['client_name', 'TEXT'],
    ['task_title', 'TEXT'],
  ]) {
    if (!workTimeColumns.has(name)) db.exec(`ALTER TABLE work_time_sessions ADD COLUMN ${name} ${definition}`);
  }
  db.exec('COMMIT');
} catch (error) {
  try {
    if (db.inTransaction) db.exec('ROLLBACK');
  } finally {
    db.close();
  }
  throw error;
}
// Portal v2: new, additive tables only (see src/v2/schema.js).
try {
  require('./v2/schema').ensure(db);
} catch (error) {
  db.close();
  throw error;
}
module.exports = { db, DB_PATH };
