import Database from 'better-sqlite3';
import { appendOnly } from './append-only.js';
import { businessDate } from './business-date.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Design rules everything else hangs off:
 *
 * 1. THE MANAGER GRAPH IS A FOREST. `manager_id` points at another
 *    employee; a CHECK rules out direct self-management and the domain
 *    layer walks the chain inside every write transaction to rule out
 *    transitive cycles (see directory.ts). Roots are employees without
 *    a manager — the seed data has two of them.
 *
 * 2. NO HARD DELETE OF EMPLOYEES. Somebody who leaves gets a last working
 *    day; whether they are `active` or `offboarded` is read from it and
 *    never stored (directory.ts: `statusSql`), so a day entered ahead needs
 *    no job to take effect. The record and its manager reference stay for
 *    history, but offboarded employees vanish from the org chart.
 *    Departments CAN be deleted, but only while empty (no employees of any
 *    status, no children).
 *
 * 3. Departments form a tree via `parent_id`, guarded the same way as
 *    the manager forest.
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
    CREATE TABLE IF NOT EXISTS departments (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      code       TEXT NOT NULL UNIQUE,
      parent_id  INTEGER REFERENCES departments(id),
      created_at TEXT NOT NULL,
      CHECK (parent_id IS NULL OR parent_id <> id)
    );

    ${employeesTable('IF NOT EXISTS employees')};

    -- Self-service (server/profile.ts). What only the person and HR see.
    CREATE TABLE IF NOT EXISTS employee_private (
      employee_id        INTEGER PRIMARY KEY REFERENCES employees(id),
      private_phone      TEXT,
      address            TEXT,
      emergency_name     TEXT,
      emergency_relation TEXT,
      emergency_phone    TEXT,
      updated_at         TEXT NOT NULL,
      updated_by         TEXT NOT NULL
    );
    -- A name or address change waiting for HR, and what HR decided.
    CREATE TABLE IF NOT EXISTS profile_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id   INTEGER NOT NULL REFERENCES employees(id),
      field         TEXT NOT NULL CHECK (field IN ('name', 'address')),
      proposed      TEXT NOT NULL,
      reason        TEXT,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
      requested_by  TEXT NOT NULL,
      requested_at  TEXT NOT NULL,
      decided_by    TEXT,
      decided_at    TEXT,
      decision_note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_profile_requests_employee ON profile_requests (employee_id, status);
    -- Which field changed, how, by whom — append-only, and without the values.
    CREATE TABLE IF NOT EXISTS profile_changes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      field       TEXT NOT NULL,
      via         TEXT NOT NULL CHECK (via IN ('self', 'request', 'hr', 'erased')),
      request_id  INTEGER REFERENCES profile_requests(id),
      actor       TEXT NOT NULL,
      at          TEXT NOT NULL
    );

    -- Every last day ever entered, corrected (\`previous\`) or taken back
    -- (NULL), and by whom: server/leaving.ts.
    CREATE TABLE IF NOT EXISTS employment_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      previous    TEXT,
      last_day    TEXT,
      actor       TEXT NOT NULL,
      at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_employment_events ON employment_events (employee_id, id);
    -- What MOD-11 has been told of it (server/time-tracking.ts): one row per
    -- person, for their newest event. The day and the person who set it are
    -- the event's, the address is the employee's; neither is copied here.
    CREATE TABLE IF NOT EXISTS last_day_reports (
      employee_id INTEGER PRIMARY KEY REFERENCES employees(id),
      event_id    INTEGER NOT NULL REFERENCES employment_events(id),
      state       TEXT NOT NULL CHECK (state IN ('waiting', 'told', 'refused', 'unknown')),
      problem     TEXT,
      booked      TEXT CHECK (booked IN ('hours', 'leave')),
      booked_last TEXT,
      asked_at    TEXT
    );

    CREATE TABLE IF NOT EXISTS onboarding_checklists (
      employee_id          INTEGER PRIMARY KEY
                             REFERENCES employees(id) ON DELETE CASCADE,
      account_created      INTEGER NOT NULL DEFAULT 0 CHECK (account_created IN (0, 1)),
      hardware_issued      INTEGER NOT NULL DEFAULT 0 CHECK (hardware_issued IN (0, 1)),
      intro_meeting_booked INTEGER NOT NULL DEFAULT 0 CHECK (intro_meeting_booked IN (0, 1))
    );
  `);

  // Leaving was a stored status and the moment somebody pressed the button;
  // now it is a day. SQLite cannot drop a column a CHECK names: rebuilt once,
  // rows and ids unchanged. Who pressed it was not written down back then.
  const columns = db.prepare("SELECT name FROM pragma_table_info('employees')").pluck().all() as string[];
  if (columns.includes('offboarded_at')) {
    const left = db.prepare('SELECT id, offboarded_at FROM employees WHERE offboarded_at IS NOT NULL ORDER BY id').all() as { id: number; offboarded_at: string }[];
    db.exec(`
      ${employeesTable('employees_next')};
      INSERT INTO employees_next (id, name, email, job_title, department_id, manager_id, phone, location, start_date, created_at)
        SELECT id, name, email, job_title, department_id, manager_id, phone, location, start_date, created_at FROM employees;
      DROP TABLE employees;
      ALTER TABLE employees_next RENAME TO employees;
    `);
    for (const { id, offboarded_at: at } of left) {
      const lastDay = businessDate(new Date(at));
      db.prepare('UPDATE employees SET last_day = ? WHERE id = ?').run(lastDay, id);
      db.prepare("INSERT INTO employment_events (employee_id, previous, last_day, actor, at) VALUES (?, NULL, ?, '(not recorded)', ?)").run(id, lastDay, at);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_employees_department ON employees (department_id);
    CREATE INDEX IF NOT EXISTS idx_employees_manager ON employees (manager_id);
  `);

  appendOnly(db, {
    employment_events: { erasable: ['actor'] },
    profile_changes: { erasable: ['actor'] },
  });
}

/** One text for a new database and for the rebuild of an older one. */
function employeesTable(name: string): string {
  return `CREATE TABLE ${name} (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      job_title     TEXT NOT NULL,
      department_id INTEGER NOT NULL REFERENCES departments(id),
      manager_id    INTEGER REFERENCES employees(id),
      phone         TEXT,
      location      TEXT,
      start_date    TEXT NOT NULL,
      -- The last working day, NULL while none is known.
      last_day      TEXT CHECK (last_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      created_at    TEXT NOT NULL,
      CHECK (manager_id IS NULL OR manager_id <> id)
    )`;
}
