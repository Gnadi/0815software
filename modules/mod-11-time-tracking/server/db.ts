import Database from 'better-sqlite3';
import { installExpensePresets } from './expense-presets.js';
import { appendOnly } from './append-only.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Two design rules everything else hangs off:
 *
 * 1. TIME IS INTEGER MINUTES, MONEY IS DERIVED. `time_entries.minutes`
 *    is a positive integer (a CHECK forbids 0/negative and caps a single
 *    entry at 24h); the whole-day cap across several entries is enforced
 *    in a transaction in tracking.ts. No billable amount is ever stored
 *    — it is always round(minutes × rate_cents ÷ 60) from the project's
 *    rate on that day (shared/time.ts), so hours and money can never drift.
 *
 * 2. APPROVAL IS APPEND-ONLY. A `timesheets` row holds the stored status
 *    of one (employee, week) — draft / submitted / approved. Every
 *    transition also writes a `timesheet_events` row (who / when / note)
 *    that is never updated or deleted, so the approval trail is a full
 *    history. An approved week LOCKS its entries: tracking.ts refuses any
 *    insert/update/delete that touches an approved week with a 409.
 */
export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // Every commit reaches the disk before it is confirmed; WAL's default does not promise that.
  db.pragma('synchronous = FULL');
  // What is erased is overwritten, not only unlinked — in the file and in every backup of it.
  db.pragma('secure_delete = ON');
  bringUp(db, SCHEMA_VERSION, schema);
  return db;
}

function schema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      name             TEXT NOT NULL,
      client           TEXT,
      billable_default INTEGER NOT NULL DEFAULT 1 CHECK (billable_default IN (0, 1)),
      rate_cents       INTEGER NOT NULL DEFAULT 0 CHECK (rate_cents >= 0),
      active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at       TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks (project_id);

    CREATE TABLE IF NOT EXISTS employees (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      email      TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS time_entries (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      project_id  INTEGER NOT NULL REFERENCES projects(id),
      task_id     INTEGER REFERENCES tasks(id),
      entry_date  TEXT NOT NULL,
      minutes     INTEGER NOT NULL CHECK (minutes > 0 AND minutes <= 1440),
      billable    INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1)),
      note        TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entries_emp_date ON time_entries (employee_id, entry_date);
    CREATE INDEX IF NOT EXISTS idx_entries_project ON time_entries (project_id);
    CREATE INDEX IF NOT EXISTS idx_entries_task ON time_entries (task_id);
    -- Range reports and the CSV export read every person's entries in a date
    -- range; (employee_id, entry_date) cannot serve that without an employee.
    CREATE INDEX IF NOT EXISTS idx_entries_date ON time_entries (entry_date);

    -- Stored status of one (employee, week) timesheet. A missing row is
    -- treated as an implicit 'draft'.
    CREATE TABLE IF NOT EXISTS timesheets (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      week_start  TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'submitted', 'approved')),
      updated_at  TEXT NOT NULL,
      UNIQUE (employee_id, week_start)
    );

    -- Append-only: approval decisions are never updated or deleted.
    CREATE TABLE IF NOT EXISTS timesheet_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      week_start  TEXT NOT NULL,
      action      TEXT NOT NULL CHECK (action IN ('submit', 'withdraw', 'approve', 'reject')),
      from_status TEXT NOT NULL,
      to_status   TEXT NOT NULL,
      actor       TEXT NOT NULL,
      note        TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_week ON timesheet_events (employee_id, week_start);
  `);

  // ── Additive, idempotent schema evolution ──────────────────────────
  // Guarded ALTERs so an existing database adopts them on the next boot,
  // exactly like MOD-04's and MOD-13's (their server/db.ts).
  const columns = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

  // Where a project came from, when it was not typed here — the reference of
  // the document transfer it was planned from, e.g. an offer number. Null for
  // every project someone created in this module, which is most of them.
  //
  // This is what makes an import IDEMPOTENT: a unique index means a second
  // import of the same offer finds the project the first one produced instead
  // of splitting one job's hours across two projects, which is the failure
  // that only shows up weeks later when someone tries to bill them.
  // `NULLS DISTINCT` is SQLite's default for unique indexes, so the many
  // projects with no origin do not collide with each other.
  if (!columns('projects').includes('origin_reference')) {
    db.exec('ALTER TABLE projects ADD COLUMN origin_reference TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_origin ON projects (origin_reference)');
  }

  // ── Planning (server/planning.ts) ────────────────────────────────────
  // A task is also a piece of planned work: where it stands, who does it, by
  // when, and how long it was expected to take. What it has cost so far is
  // never stored — it is the time booked against it.
  db.exec(`
    -- A milestone is a date and a name. Whether it is reached is derived —
    -- every task attached to it is done — never ticked off by hand.
    CREATE TABLE IF NOT EXISTS milestones (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name       TEXT    NOT NULL,
      due_date   TEXT    NOT NULL,
      created_at TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones (project_id);

    -- Every move of a task across the board, append-only, with the person.
    CREATE TABLE IF NOT EXISTS task_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_status TEXT    NOT NULL,
      to_status   TEXT    NOT NULL,
      actor       TEXT    NOT NULL,
      note        TEXT,
      at          TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events (task_id);
  `);

  const taskColumns = columns('tasks');
  if (!taskColumns.includes('status')) {
    db.exec("ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'review', 'done'))");
  }
  if (!taskColumns.includes('assignee_id')) db.exec('ALTER TABLE tasks ADD COLUMN assignee_id INTEGER REFERENCES employees(id)');
  if (!taskColumns.includes('due_date')) db.exec('ALTER TABLE tasks ADD COLUMN due_date TEXT');
  if (!taskColumns.includes('estimate_minutes')) {
    db.exec('ALTER TABLE tasks ADD COLUMN estimate_minutes INTEGER CHECK (estimate_minutes IS NULL OR estimate_minutes > 0)');
  }
  if (!taskColumns.includes('milestone_id')) db.exec('ALTER TABLE tasks ADD COLUMN milestone_id INTEGER REFERENCES milestones(id)');
  if (!taskColumns.includes('description')) db.exec('ALTER TABLE tasks ADD COLUMN description TEXT');
  // A budget in hours for the whole project; spent is derived from the entries.
  // A new hourly rate holds from a day on (server/rates.ts). `projects.rate_cents`
  // is the rate from the beginning; every change after that is a row here,
  // append-only — a second row for the same day replaces the first.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_rates (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      valid_from TEXT    NOT NULL,
      rate_cents INTEGER NOT NULL CHECK (rate_cents >= 0),
      actor      TEXT    NOT NULL,
      created_at TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_rates ON project_rates (project_id, valid_from, id);
  `);
  if (!columns('projects').includes('budget_minutes')) {
    db.exec('ALTER TABLE projects ADD COLUMN budget_minutes INTEGER CHECK (budget_minutes IS NULL OR budget_minutes > 0)');
  }

  // ── Working time (server/schedules.ts, server/flextime.ts) ───────────
  db.exec(`
    -- A person's working-time model from a date on: which weekdays (ISO,
    -- Monday = 1) and how many minutes a week. A contract change is a new row
    -- from its date, never an edit — otherwise last year's leave and flexitime
    -- would silently re-price. No weekly target (NULL) means no flexitime
    -- account; the work days still decide what a day of leave costs.
    CREATE TABLE IF NOT EXISTS work_schedules (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id    INTEGER NOT NULL REFERENCES employees(id),
      valid_from     TEXT    NOT NULL,
      weekly_minutes INTEGER CHECK (weekly_minutes IS NULL OR (weekly_minutes > 0 AND weekly_minutes <= 4200)),
      work_days      TEXT    NOT NULL,
      note           TEXT,
      actor          TEXT    NOT NULL,
      created_at     TEXT    NOT NULL,
      UNIQUE (employee_id, valid_from)
    );

    -- What moves a flexitime balance besides the days themselves, append-only:
    -- the balance brought in when the account starts, corrections, and
    -- overtime paid out (stored negative — it leaves the account). The balance
    -- itself is derived: these rows plus, per day, worked minus due.
    CREATE TABLE IF NOT EXISTS flex_entries (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id    INTEGER NOT NULL REFERENCES employees(id),
      kind           TEXT    NOT NULL CHECK (kind IN ('opening', 'adjustment', 'payout')),
      minutes        INTEGER NOT NULL CHECK (minutes <> 0),
      effective_date TEXT    NOT NULL,
      note           TEXT,
      actor          TEXT    NOT NULL,
      created_at     TEXT    NOT NULL,
      CHECK (kind <> 'payout' OR minutes < 0)
    );
    CREATE INDEX IF NOT EXISTS idx_flex_entries_employee ON flex_entries (employee_id, effective_date);
  `);

  // ── Absences (server/leave.ts) ───────────────────────────────────────

  db.exec(`
    -- The leave each person is entitled to, as an append-only ledger per year:
    -- the yearly allowance, what was carried over, corrections. Remaining
    -- leave is derived from it and the approved requests, never stored.
    CREATE TABLE IF NOT EXISTS leave_entitlements (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      year        INTEGER NOT NULL,
      kind        TEXT    NOT NULL CHECK (kind IN ('allowance', 'carryover', 'adjustment')),
      days        REAL    NOT NULL CHECK (days <> 0),
      note        TEXT,
      actor       TEXT    NOT NULL,
      created_at  TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leave_entitlements_employee ON leave_entitlements (employee_id, year);

    -- A request and where it stands. What it costs in days is derived from
    -- the dates, the person's work days and the holidays — never stored.
    CREATE TABLE IF NOT EXISTS leave_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id   INTEGER NOT NULL REFERENCES employees(id),
      type          TEXT    NOT NULL CHECK (type IN ('vacation', 'sick', 'special', 'unpaid', 'comp_time')),
      start_date    TEXT    NOT NULL,
      end_date      TEXT    NOT NULL,
      half_day      INTEGER NOT NULL DEFAULT 0 CHECK (half_day IN (0, 1)),
      note          TEXT,
      status        TEXT    NOT NULL CHECK (status IN ('requested', 'approved', 'rejected', 'withdrawn')),
      created_by    TEXT    NOT NULL,
      created_at    TEXT    NOT NULL,
      decided_by    TEXT,
      decided_at    TEXT,
      decision_note TEXT,
      CHECK (start_date <= end_date),
      CHECK (half_day = 0 OR start_date = end_date)
    );
    CREATE INDEX IF NOT EXISTS idx_leave_requests_employee ON leave_requests (employee_id, start_date);
    -- Sick leave carries no note (server/app.ts). One from before that was a
    -- reason somebody wrote down: health data nobody may keep, so it goes.
    UPDATE leave_requests SET note = NULL WHERE type = 'sick' AND note IS NOT NULL;

    -- Every step of every request, append-only, with the person.
    CREATE TABLE IF NOT EXISTS leave_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES leave_requests(id),
      type       TEXT    NOT NULL,
      actor      TEXT    NOT NULL,
      note       TEXT,
      at         TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leave_events_request ON leave_events (request_id);

    -- The holiday calendar: the country, and regional or company days off.
    -- A running timer, one per person; how long it has run is derived from
    -- started_at. Stopping it writes an ordinary time entry (server/timer.ts).
    CREATE TABLE IF NOT EXISTS timers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL UNIQUE REFERENCES employees(id),
      project_id  INTEGER NOT NULL REFERENCES projects(id),
      task_id     INTEGER REFERENCES tasks(id),
      note        TEXT,
      billable    INTEGER CHECK (billable IS NULL OR billable IN (0, 1)),
      started_at  TEXT NOT NULL,
      started_by  TEXT NOT NULL
    );
    -- Every start, stop and discard, with the person — append-only.
    CREATE TABLE IF NOT EXISTS timer_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      kind        TEXT NOT NULL CHECK (kind IN ('start', 'stop', 'discard')),
      project_id  INTEGER NOT NULL,
      task_id     INTEGER,
      started_at  TEXT NOT NULL,
      minutes     INTEGER,
      entry_id    INTEGER,
      capped      INTEGER NOT NULL DEFAULT 0,
      actor       TEXT NOT NULL,
      at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_timer_events_employee ON timer_events (employee_id);
    -- Each reminder sent, once per (kind, person, what it is about) — append-only.
    CREATE TABLE IF NOT EXISTS reminders_sent (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL CHECK (kind IN ('week_not_submitted', 'timer_running')),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      ref         TEXT NOT NULL,
      to_address  TEXT NOT NULL,
      channel     TEXT NOT NULL,
      sent_at     TEXT NOT NULL,
      UNIQUE (kind, employee_id, ref)
    );
    -- The timer's time zone and the reminders (server/timer.ts, server/reminders.ts).
    CREATE TABLE IF NOT EXISTS timer_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS leave_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );
  `);

  // An entry the timer wrote keeps when it ran, and whether it was capped.
  const entryColumns = columns('time_entries');
  if (!entryColumns.includes('timer_started_at')) db.exec('ALTER TABLE time_entries ADD COLUMN timer_started_at TEXT');
  if (!entryColumns.includes('timer_stopped_at')) db.exec('ALTER TABLE time_entries ADD COLUMN timer_stopped_at TEXT');
  if (!entryColumns.includes('timer_capped')) db.exec('ALTER TABLE time_entries ADD COLUMN timer_capped INTEGER NOT NULL DEFAULT 0');
  // The app names each entry it books: sent twice — Enter pressed again on a
  // slow connection, an answer that got lost — it is still one hour, not two.
  if (!entryColumns.includes('client_id')) db.exec('ALTER TABLE time_entries ADD COLUMN client_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_client ON time_entries (employee_id, client_id)');

  // ── Expenses (server/expenses.ts) ────────────────────────────────────
  // Travel and out-of-pocket costs, claimed by the person and decided by the
  // office. What anything is worth is DERIVED: a per diem from the trip's
  // times and the rate in force on its day, mileage from the kilometres, a
  // claim's total from its items. Rates are versioned and append-only, and a
  // claim prices itself with the rates known when it was submitted
  // (`rates_known`, the highest rate id then), so a later correction never
  // re-prices what was decided.
  db.exec(`
    CREATE TABLE IF NOT EXISTS expense_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );

    -- A rate from a date on. A change is a new row, never an edit; on the
    -- same date the later row wins. Foreign rates carry their country (the
    -- name as the Auslandsreisesätze list it); domestic ones carry none.
    -- Statutory presets are stamped with their key, so a new release adds a
    -- preset once and never twice.
    CREATE TABLE IF NOT EXISTS expense_rates (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      kind         TEXT    NOT NULL,
      country      TEXT,
      valid_from   TEXT    NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 100000),
      basis        TEXT,
      preset       TEXT UNIQUE,
      actor        TEXT    NOT NULL,
      created_at   TEXT    NOT NULL,
      CHECK ((kind IN ('per_diem_abroad', 'night_abroad')) = (country IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_expense_rates_kind ON expense_rates (kind, country, valid_from);

    -- A business trip: when, where, why. Its per diem is derived from the
    -- times; meals[i] is the paid lunches and dinners in period i; nights_flat
    -- is the nights claimed at the flat rate, i.e. without a hotel receipt.
    -- client_id makes an offline capture idempotent: the app mints it, and a
    -- retry after a dropped connection finds the row the first try wrote.
    CREATE TABLE IF NOT EXISTS expense_trips (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      client_id   TEXT,
      purpose     TEXT    NOT NULL,
      destination TEXT    NOT NULL,
      country     TEXT,
      start_local TEXT    NOT NULL,
      end_local   TEXT    NOT NULL,
      border_out  TEXT,
      border_in   TEXT,
      meals       TEXT    NOT NULL DEFAULT '[]',
      nights_flat INTEGER NOT NULL DEFAULT 0 CHECK (nights_flat >= 0),
      project_id  INTEGER REFERENCES projects(id),
      note        TEXT,
      created_by  TEXT    NOT NULL,
      created_at  TEXT    NOT NULL,
      updated_at  TEXT    NOT NULL,
      CHECK (start_local < end_local),
      UNIQUE (employee_id, client_id)
    );

    -- A drive with one's own vehicle (Kilometergeld). Kilometres in tenths.
    CREATE TABLE IF NOT EXISTS expense_mileage (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      client_id   TEXT,
      trip_id     INTEGER REFERENCES expense_trips(id),
      travel_date TEXT    NOT NULL,
      from_place  TEXT    NOT NULL,
      to_place    TEXT    NOT NULL,
      purpose     TEXT    NOT NULL,
      km_tenths   INTEGER NOT NULL CHECK (km_tenths > 0 AND km_tenths <= 50000),
      vehicle     TEXT    NOT NULL CHECK (vehicle IN ('car', 'motorbike', 'bicycle')),
      passengers  INTEGER NOT NULL DEFAULT 0 CHECK (passengers >= 0 AND passengers <= 8),
      created_by  TEXT    NOT NULL,
      created_at  TEXT    NOT NULL,
      updated_at  TEXT    NOT NULL,
      UNIQUE (employee_id, client_id)
    );

    -- A receipt: what was paid, to whom, at what VAT rates. rksv_code is the
    -- Austrian till code exactly as scanned, re-read on the server; its till
    -- and receipt number (rksv_key) are unique across everyone, so the same
    -- receipt cannot be claimed twice — by one person or by two.
    CREATE TABLE IF NOT EXISTS expense_receipts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id  INTEGER NOT NULL REFERENCES employees(id),
      client_id    TEXT,
      trip_id      INTEGER REFERENCES expense_trips(id),
      receipt_date TEXT    NOT NULL,
      merchant     TEXT    NOT NULL,
      category     TEXT    NOT NULL,
      description  TEXT,
      gross_cents  INTEGER NOT NULL CHECK (gross_cents > 0 AND gross_cents <= 10000000),
      vat_lines    TEXT    NOT NULL DEFAULT '[]',
      paid_by      TEXT    NOT NULL CHECK (paid_by IN ('private', 'company')),
      source       TEXT    NOT NULL CHECK (source IN ('manual', 'rksv')),
      rksv_code    TEXT,
      rksv_key     TEXT UNIQUE,
      project_id   INTEGER REFERENCES projects(id),
      created_by   TEXT    NOT NULL,
      created_at   TEXT    NOT NULL,
      updated_at   TEXT    NOT NULL,
      UNIQUE (employee_id, client_id)
    );

    -- The picture or PDF of a receipt, one per receipt, kept in the database
    -- like everything else this module holds (and so in every backup).
    CREATE TABLE IF NOT EXISTS expense_files (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id   INTEGER NOT NULL UNIQUE REFERENCES expense_receipts(id) ON DELETE CASCADE,
      content_type TEXT    NOT NULL,
      size_bytes   INTEGER NOT NULL,
      sha256       TEXT    NOT NULL,
      data         BLOB    NOT NULL,
      created_by   TEXT    NOT NULL,
      created_at   TEXT    NOT NULL
    );

    -- A claim gathers items and goes through approval. Its status is stored
    -- (like a timesheet's), every step is an event, and its money is derived.
    CREATE TABLE IF NOT EXISTS expense_claims (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      number        TEXT    NOT NULL UNIQUE,
      employee_id   INTEGER NOT NULL REFERENCES employees(id),
      client_id     TEXT,
      title         TEXT    NOT NULL,
      status        TEXT    NOT NULL CHECK (status IN ('submitted', 'approved', 'rejected', 'withdrawn', 'paid')),
      submitted_by  TEXT    NOT NULL,
      submitted_at  TEXT    NOT NULL,
      decided_by    TEXT,
      decided_at    TEXT,
      decision_note TEXT,
      -- How it is priced, fixed when it is submitted: the rates known then
      -- (the highest rate id), the per diem mode and the time zone. What was
      -- asked for is what is decided and what is paid.
      rates_known   INTEGER NOT NULL,
      per_diem_mode TEXT    NOT NULL CHECK (per_diem_mode IN ('24h', 'calendar')),
      timezone      TEXT    NOT NULL,
      payout_mode   TEXT CHECK (payout_mode IS NULL OR payout_mode IN ('payroll', 'invoicing')),
      handed_over_ref TEXT,
      paid_at       TEXT,
      paid_ref      TEXT,
      UNIQUE (employee_id, client_id)
    );

    -- Which items a claim holds. Kept when a claim is rejected or withdrawn,
    -- so the record says what was asked for; an item is locked while it is in
    -- a claim that is submitted, approved or paid.
    CREATE TABLE IF NOT EXISTS expense_claim_items (
      claim_id  INTEGER NOT NULL REFERENCES expense_claims(id),
      item_type TEXT    NOT NULL CHECK (item_type IN ('trip', 'mileage', 'receipt')),
      item_id   INTEGER NOT NULL,
      PRIMARY KEY (claim_id, item_type, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_expense_claim_items_item ON expense_claim_items (item_type, item_id);

    -- Every step of every claim, append-only, with the person — and the
    -- total that step was taken on, as the record of what was shown then.
    -- Nothing reads it to pay: the money is derived from the items. It keeps
    -- what a rejected claim asked for after its items have been corrected.
    CREATE TABLE IF NOT EXISTS expense_claim_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id    INTEGER NOT NULL REFERENCES expense_claims(id),
      type        TEXT    NOT NULL,
      actor       TEXT    NOT NULL,
      note        TEXT,
      total_cents INTEGER NOT NULL,
      at          TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_expense_claim_events_claim ON expense_claim_events (claim_id);

    -- Where a person's expenses are paid to, append-only: the current account
    -- is the latest row. A change of account is how payroll fraud works, so
    -- each one is kept with who made it.
    CREATE TABLE IF NOT EXISTS expense_bank_accounts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      holder      TEXT    NOT NULL,
      iban        TEXT    NOT NULL,
      bic         TEXT,
      actor       TEXT    NOT NULL,
      created_at  TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_expense_bank_employee ON expense_bank_accounts (employee_id, id);
  `);
  installExpensePresets(db);

  // A change to somebody's hours, as they were and as they became (rule 4):
  // the entry itself only shows the last of them, and nothing once deleted.
  // No foreign key on the entry for that reason; the person's go with them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS time_entry_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id    INTEGER NOT NULL,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      action      TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
      before      TEXT,
      after       TEXT,
      actor       TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entry_events_entry ON time_entry_events (entry_id, id);
    CREATE INDEX IF NOT EXISTS idx_entry_events_person ON time_entry_events (employee_id, id);
  `);

  // 'withdraw' came later than the CHECK on timesheet_events.action, which
  // SQLite cannot alter: rebuilt once, rows and ids unchanged.
  const weekEvents = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'timesheet_events'").get() as { sql: string };
  if (!weekEvents.sql.includes("'withdraw'")) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE timesheet_events_next (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          employee_id INTEGER NOT NULL REFERENCES employees(id),
          week_start  TEXT NOT NULL,
          action      TEXT NOT NULL CHECK (action IN ('submit', 'withdraw', 'approve', 'reject')),
          from_status TEXT NOT NULL,
          to_status   TEXT NOT NULL,
          actor       TEXT NOT NULL,
          note        TEXT,
          created_at  TEXT NOT NULL
        );
        INSERT INTO timesheet_events_next SELECT id, employee_id, week_start, action, from_status, to_status, actor, note, created_at FROM timesheet_events;
        DROP TABLE timesheet_events;
        ALTER TABLE timesheet_events_next RENAME TO timesheet_events;
        CREATE INDEX IF NOT EXISTS idx_events_week ON timesheet_events (employee_id, week_start);
      `);
    })();
  }

  // The last day of employment: from the day after, nothing is due.
  if (!columns('employees').includes('left_on')) db.exec('ALTER TABLE employees ADD COLUMN left_on TEXT');

  // A model entered wrongly is corrected by another row for the same date, or
  // one that takes it away (`removed`); the newest row for a date holds. The
  // table refused that with a UNIQUE, which SQLite cannot drop: rebuilt once.
  if (!columns('work_schedules').includes('removed')) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE work_schedules_next (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          employee_id    INTEGER NOT NULL REFERENCES employees(id),
          valid_from     TEXT    NOT NULL,
          weekly_minutes INTEGER CHECK (weekly_minutes IS NULL OR (weekly_minutes > 0 AND weekly_minutes <= 4200)),
          work_days      TEXT    NOT NULL,
          note           TEXT,
          actor          TEXT    NOT NULL,
          created_at     TEXT    NOT NULL,
          removed        INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
        );
        INSERT INTO work_schedules_next SELECT id, employee_id, valid_from, weekly_minutes, work_days, note, actor, created_at, 0 FROM work_schedules;
        DROP TABLE work_schedules;
        ALTER TABLE work_schedules_next RENAME TO work_schedules;
      `);
    })();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_work_schedules_date ON work_schedules (employee_id, valid_from, id);
    -- The models that count. Everything derived reads these, never the table.
    CREATE VIEW IF NOT EXISTS work_schedules_in_force AS
      SELECT s.id, s.employee_id, s.valid_from, s.weekly_minutes, s.work_days, s.note, s.actor, s.created_at
        FROM work_schedules s
       WHERE s.removed = 0
         AND NOT EXISTS (SELECT 1 FROM work_schedules n WHERE n.employee_id = s.employee_id AND n.valid_from = s.valid_from AND n.id > s.id);
  `);
  appendOnly(db, {
    expense_claim_events: { erasable: ['note', 'actor'] },
    flex_entries: { erasable: ['note'] },
    leave_events: { erasable: ['note', 'actor'] },
    timesheet_events: { erasable: ['note', 'actor'] },
    time_entry_events: { erasable: ['before', 'after', 'actor'], goesWith: ['employees', 'employee_id'] },
    timer_events: { erasable: ['actor'] },
    task_events: { goesWith: ['tasks', 'task_id'] },
  });
}
