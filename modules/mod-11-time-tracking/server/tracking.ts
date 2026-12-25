import { rateOn, type ProjectRate } from '../shared/rates.js';
import { RATE_SQL, ratesByProject, setRate } from './rates.js';
import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import { businessDate } from './business-date.js';
import { billableCents, MAX_MINUTES_PER_DAY, weekEndOf, weekStartOf } from '../shared/time.js';
import type {
  DaySheet,
  Employee,
  EmployeeRollup,
  Project,
  ProjectRollup,
  Task,
  TaskStatus,
  TimeEntry,
  TimesheetAction,
  TimesheetDetail,
  TimesheetEvent,
  TimesheetRow,
  TimesheetStatus,
  TimeEntryChange,
} from '../shared/types.js';

/** Error with an HTTP status and optional per-field details. */
export class DomainError extends Error {
  status: number;
  details: { field: string; message: string }[];

  constructor(status: number, message: string, details: { field: string; message: string }[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * "YYYY-MM-DD" for today where the people work — the default entry date. Not
 * the UTC day: at 00:30 in Vienna that is still yesterday, and hours landed
 * on yesterday's (perhaps already submitted) week.
 */
export function todayIso(): string {
  return businessDate();
}

function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

// ── Projects & tasks ─────────────────────────────────────────────────

interface ProjectStored {
  id: number;
  name: string;
  client: string | null;
  billable_default: number;
  rate_cents: number;
  active: number;
  created_at: string;
  budget_minutes: number | null;
}

export interface TaskStored {
  id: number;
  project_id: number;
  name: string;
  active: number;
  status: TaskStatus;
  assignee_id: number | null;
  assignee_name: string | null;
  due_date: string | null;
  estimate_minutes: number | null;
  milestone_id: number | null;
  description: string | null;
  entry_count: number;
  spent_minutes: number;
}

/** Tasks with what they cost so far — the one query every task view reads. */
export const TASK_SELECT = `
  SELECT t.id, t.project_id, t.name, t.active, t.status, t.assignee_id, e.name AS assignee_name, t.due_date,
         t.estimate_minutes, t.milestone_id, t.description,
         (SELECT COUNT(*) FROM time_entries x WHERE x.task_id = t.id) AS entry_count,
         (SELECT COALESCE(SUM(minutes), 0) FROM time_entries x WHERE x.task_id = t.id) AS spent_minutes
    FROM tasks t LEFT JOIN employees e ON e.id = t.assignee_id`;

export function toTask(row: TaskStored): Task {
  return { ...row, active: row.active === 1 };
}

function tasksOf(db: Database.Database, projectId: number): Task[] {
  const rows = db.prepare(`${TASK_SELECT} WHERE t.project_id = ? ORDER BY t.name`).all(projectId) as TaskStored[];
  return rows.map(toTask);
}

function toProjectHead(row: ProjectStored, rates: ProjectRate[]): Omit<Project, 'entry_count' | 'tasks'> {
  return {
    id: row.id,
    name: row.name,
    client: row.client,
    billable_default: row.billable_default === 1,
    rate_cents: rateOn(rates, todayIso()),
    rates,
    active: row.active === 1,
    created_at: row.created_at,
    budget_minutes: row.budget_minutes,
  };
}

function toProject(db: Database.Database, row: ProjectStored): Project {
  return {
    ...toProjectHead(row, ratesByProject(db, row.id).get(row.id) ?? []),
    entry_count: (
      db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE project_id = ?').get(row.id) as {
        n: number;
      }
    ).n,
    tasks: tasksOf(db, row.id),
  };
}

export function getProject(db: Database.Database, id: number): Project {
  const row = requireRow(
    db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectStored | undefined,
    'Project',
  );
  return toProject(db, row);
}

/**
 * Every project with its tasks, rates and entry count. Four queries whatever the
 * number of projects — `toProject` would take two per project, and this list
 * feeds every picker and the shell summary.
 */
export function listProjects(db: Database.Database, includeArchived = true): Project[] {
  const where = includeArchived ? '' : 'WHERE active = 1';
  const rows = db.prepare(`SELECT * FROM projects ${where} ORDER BY active DESC, name`).all() as ProjectStored[];
  const counts = new Map(
    (db.prepare('SELECT project_id, COUNT(*) AS n FROM time_entries GROUP BY project_id').all() as { project_id: number; n: number }[]).map((r) => [r.project_id, r.n]),
  );
  const rates = ratesByProject(db);
  const tasks = new Map<number, Task[]>();
  const taskRows = db
    .prepare(`${TASK_SELECT} WHERE t.project_id IN (SELECT id FROM projects ${where}) ORDER BY t.name`)
    .all() as TaskStored[];
  for (const t of taskRows) tasks.set(t.project_id, [...(tasks.get(t.project_id) ?? []), toTask(t)]);
  return rows.map((row) => ({ ...toProjectHead(row, rates.get(row.id) ?? []), entry_count: counts.get(row.id) ?? 0, tasks: tasks.get(row.id) ?? [] }));
}

export interface ProjectInput {
  name: string;
  client: string | null;
  billableDefault: boolean;
  /** Omitted: 0 for a new project, unchanged for an existing one. */
  rateCents?: number;
  /** The day a changed rate starts to hold; omitted: today. */
  rateValidFrom?: string;
  active: boolean;
  /** Planned hours for the project in minutes; null clears it, omitted keeps it. */
  budgetMinutes?: number | null;
  /** Injectable creation stamp. Defaults to now; the API never supplies it. */
  createdAt?: string;
}

export function createProject(db: Database.Database, input: ProjectInput): number {
  const info = db
    .prepare(
      `INSERT INTO projects (name, client, billable_default, rate_cents, active, budget_minutes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.client,
      input.billableDefault ? 1 : 0,
      input.rateCents ?? 0,
      input.active ? 1 : 0,
      input.budgetMinutes ?? null,
      input.createdAt ?? nowIso(),
    );
  return Number(info.lastInsertRowid);
}

export function updateProject(db: Database.Database, id: number, input: ProjectInput, actor: string): void {
  const current = getProject(db, id);
  if (input.rateCents !== undefined) {
    setRate(db, id, input.rateCents, input.rateValidFrom ?? todayIso(), input.rateValidFrom !== undefined, actor, nowIso());
  }
  db.prepare(
    'UPDATE projects SET name = ?, client = ?, billable_default = ?, active = ?, budget_minutes = ? WHERE id = ?',
  ).run(
    input.name,
    input.client,
    input.billableDefault ? 1 : 0,
    input.active ? 1 : 0,
    input.budgetMinutes === undefined ? current.budget_minutes : input.budgetMinutes,
    id,
  );
}

/** Delete a project. One with time entries cannot be deleted → 409 (archive instead). */
export function deleteProject(db: Database.Database, id: number): void {
  getProject(db, id);
  const used = db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE project_id = ?').get(id) as {
    n: number;
  };
  if (used.n > 0) {
    throw new DomainError(409, 'Project has time entries and cannot be deleted — archive it instead');
  }
  const moved = db
    .prepare('SELECT COUNT(*) AS n FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.project_id = ?')
    .get(id) as { n: number };
  if (moved.n > 0) throw new DomainError(409, 'Project has a history on the board and cannot be deleted — archive it instead');
  if (db.prepare('SELECT 1 FROM timers WHERE project_id = ?').get(id)) throw new DomainError(409, 'A timer is running on this project — stop or discard it first');
  if (db.prepare('SELECT 1 FROM expense_trips WHERE project_id = ? UNION ALL SELECT 1 FROM expense_receipts WHERE project_id = ?').get(id, id)) {
    throw new DomainError(409, 'Trips or expenses are booked on this project — archive it instead');
  }
  db.prepare('DELETE FROM projects WHERE id = ?').run(id); // cascades to tasks (all unused)
}

export function createTask(db: Database.Database, projectId: number, name: string): number {
  getProject(db, projectId);
  const info = db
    .prepare('INSERT INTO tasks (project_id, name, active) VALUES (?, ?, 1)')
    .run(projectId, name);
  return Number(info.lastInsertRowid);
}

export function updateTask(db: Database.Database, id: number, name: string, active: boolean): void {
  const existing = db.prepare('SELECT id FROM tasks WHERE id = ?').get(id);
  requireRow(existing, 'Task');
  db.prepare('UPDATE tasks SET name = ?, active = ? WHERE id = ?').run(name, active ? 1 : 0, id);
}

export function deleteTask(db: Database.Database, id: number): void {
  const existing = db.prepare('SELECT id FROM tasks WHERE id = ?').get(id);
  requireRow(existing, 'Task');
  const used = db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE task_id = ?').get(id) as {
    n: number;
  };
  if (used.n > 0) {
    throw new DomainError(409, 'Task has time entries and cannot be deleted — deactivate it instead');
  }
  // Its moves across the board are history; a task that has moved stays.
  const moved = db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(id) as { n: number };
  if (moved.n > 0) throw new DomainError(409, 'Task has a history on the board and cannot be deleted — deactivate it instead');
  if (db.prepare('SELECT 1 FROM timers WHERE task_id = ?').get(id)) throw new DomainError(409, 'A timer is running on this task — stop or discard it first');
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}

// ── Employees ────────────────────────────────────────────────────────

interface EmployeeStored {
  id: number;
  name: string;
  email: string | null;
  left_on: string | null;
  created_at: string;
}

function toEmployee(db: Database.Database, row: EmployeeStored): Employee {
  // Today's working-time model (server/schedules.ts); Monday to Friday and no
  // flexitime account for someone who has none yet.
  const schedule = db
    .prepare('SELECT work_days, weekly_minutes FROM work_schedules_in_force WHERE employee_id = ? AND valid_from <= ? ORDER BY valid_from DESC LIMIT 1')
    .get(row.id, todayIso()) as { work_days: string; weekly_minutes: number | null } | undefined;
  return {
    ...row,
    work_days: schedule?.work_days ?? '12345',
    weekly_minutes: schedule?.weekly_minutes ?? null,
    entry_count: (
      db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE employee_id = ?').get(row.id) as {
        n: number;
      }
    ).n,
  };
}

export function getEmployee(db: Database.Database, id: number): Employee {
  const row = requireRow(
    db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as EmployeeStored | undefined,
    'Employee',
  );
  return toEmployee(db, row);
}

/**
 * Every employee with today's schedule and entry count — three queries in
 * all, not two per person. The schedule is the newest one in force today,
 * as in `toEmployee` (the view has one per person and date, so no tie).
 */
export function listEmployees(db: Database.Database): Employee[] {
  const rows = db.prepare('SELECT * FROM employees ORDER BY name').all() as EmployeeStored[];
  const today = todayIso();
  const schedules = new Map(
    (
      db
        .prepare(
          `SELECT s.employee_id, s.work_days, s.weekly_minutes FROM work_schedules_in_force s
            WHERE s.valid_from = (SELECT MAX(x.valid_from) FROM work_schedules_in_force x WHERE x.employee_id = s.employee_id AND x.valid_from <= ?)`,
        )
        .all(today) as { employee_id: number; work_days: string; weekly_minutes: number | null }[]
    ).map((s) => [s.employee_id, s]),
  );
  const counts = new Map(
    (db.prepare('SELECT employee_id, COUNT(*) AS n FROM time_entries GROUP BY employee_id').all() as { employee_id: number; n: number }[]).map((r) => [r.employee_id, r.n]),
  );
  return rows.map((row) => {
    const schedule = schedules.get(row.id);
    return {
      ...row,
      work_days: schedule?.work_days ?? '12345',
      weekly_minutes: schedule?.weekly_minutes ?? null,
      entry_count: counts.get(row.id) ?? 0,
    };
  });
}

export interface EmployeeInput {
  name: string;
  email: string | null;
  /** The last day of employment; null takes it back, undefined leaves it as it is. */
  leftOn?: string | null;
}

export function createEmployee(db: Database.Database, input: EmployeeInput): number {
  assertEmailFree(db, input.email, null);
  const info = db
    .prepare('INSERT INTO employees (name, email, left_on, created_at) VALUES (?, ?, ?, ?)')
    .run(input.name, input.email, input.leftOn ?? null, nowIso());
  return Number(info.lastInsertRowid);
}

/** One address, one person: who somebody is here, and whose hours are theirs, hangs on it. */
function assertEmailFree(db: Database.Database, email: string | null, except: number | null): void {
  if (email === null) return;
  const taken = db.prepare('SELECT name FROM employees WHERE lower(email) = lower(?) AND id IS NOT ?').get(email, except) as { name: string } | undefined;
  if (taken) throw new DomainError(422, 'Validation failed', [{ field: 'email', message: `${taken.name} already has this address` }]);
}

/**
 * The address says which login a record belongs to, and so whose week, leave
 * and claims somebody may not decide. Hence nobody changes their own: with it
 * blanked for a minute, a manager would be approving a stranger.
 */
export function updateEmployee(db: Database.Database, id: number, input: EmployeeInput, actor: string): void {
  const before = getEmployee(db, id);
  if ((before.email ?? '').toLowerCase() !== (input.email ?? '').toLowerCase()) {
    if (before.email?.toLowerCase() === actor.toLowerCase()) {
      throw new DomainError(403, 'Nobody changes the address of their own record — somebody else with manage access has to');
    }
    assertEmailFree(db, input.email, id);
  }
  const leftOn = input.leftOn === undefined ? before.left_on : input.leftOn;
  if (leftOn !== null && leftOn !== before.left_on) assertNothingAfter(db, id, leftOn);
  db.prepare('UPDATE employees SET name = ?, email = ?, left_on = ? WHERE id = ?').run(input.name, input.email, leftOn, id);
}

/**
 * The states a refusal names in its sentence ("This claim is already paid"):
 * of timesheets, absences, expense claims and the board's columns. Listed so
 * that the catalogue has the word that fits there.
 */
export const STATUS_WORDS = [
  msg('draft'), msg('submitted'), msg('approved'), msg('requested'), msg('rejected'), msg('withdrawn'), msg('paid'),
  msg('todo'), msg('in progress'), msg('review'), msg('done'),
];

/** What lies after somebody's last day. Of its own kind so that the directory can be told in figures (directory-peer.ts). */
export class BookedAfterError extends DomainError {
  constructor(
    message: string,
    readonly what: 'hours' | 'leave',
    readonly last: string,
  ) {
    super(409, message);
  }
}

/** Hours or leave after the last day contradict it: one of the two is wrong, and only a person knows which. */
function assertNothingAfter(db: Database.Database, id: number, leftOn: string): void {
  const worked = (db.prepare('SELECT MAX(entry_date) AS last FROM time_entries WHERE employee_id = ? AND entry_date > ?').get(id, leftOn) as { last: string | null }).last;
  if (worked) throw new BookedAfterError(`Hours are recorded up to ${worked} — correct them first, or give that day as the last one`, 'hours', worked);
  const away = (
    db.prepare("SELECT MAX(end_date) AS last FROM leave_requests WHERE employee_id = ? AND status IN ('requested', 'approved') AND end_date > ?").get(id, leftOn) as { last: string | null }
  ).last;
  if (away) throw new BookedAfterError(`Leave is entered up to ${away} — withdraw or correct it first`, 'leave', away);
}

/** Nothing is recorded for somebody after their last day. */
export function assertEmployed(db: Database.Database, employeeId: number, date: string, field: string): void {
  const { name, left_on: leftOn } = getEmployee(db, employeeId);
  if (leftOn !== null && date > leftOn) throw new DomainError(422, 'Validation failed', [{ field, message: `${name}'s last day was ${leftOn}` }]);
}

export function deleteEmployee(db: Database.Database, id: number): void {
  getEmployee(db, id);
  const used = db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE employee_id = ?').get(id) as {
    n: number;
  };
  if (used.n > 0) {
    throw new DomainError(409, 'Employee has time entries and cannot be deleted');
  }
  const leave = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM leave_requests WHERE employee_id = ?) + (SELECT COUNT(*) FROM leave_entitlements WHERE employee_id = ?)
            + (SELECT COUNT(*) FROM work_schedules WHERE employee_id = ?) + (SELECT COUNT(*) FROM flex_entries WHERE employee_id = ?)
            + (SELECT COUNT(*) FROM timers WHERE employee_id = ?) + (SELECT COUNT(*) FROM timer_events WHERE employee_id = ?)
            + (SELECT COUNT(*) FROM reminders_sent WHERE employee_id = ?) AS n`,
    )
    .get(id, id, id, id, id, id, id) as { n: number };
  if (leave.n > 0) throw new DomainError(409, 'Employee has leave, working-time or timer records and cannot be deleted');
  // Expenses are kept for the retention period (§ 132 BAO): the person stays with them.
  const expenses = (
    db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM expense_trips WHERE employee_id = ?) + (SELECT COUNT(*) FROM expense_mileage WHERE employee_id = ?)
              + (SELECT COUNT(*) FROM expense_receipts WHERE employee_id = ?) + (SELECT COUNT(*) FROM expense_claims WHERE employee_id = ?)
              + (SELECT COUNT(*) FROM expense_bank_accounts WHERE employee_id = ?) AS n`,
      )
      .get(id, id, id, id, id) as { n: number }
  ).n;
  if (expenses > 0) throw new DomainError(409, 'Employee has expense records and cannot be deleted');
  if (db.prepare('SELECT 1 FROM tasks WHERE assignee_id = ?').get(id)) throw new DomainError(409, 'Employee is still assigned to tasks — give those to somebody else first');
  db.prepare('DELETE FROM employees WHERE id = ?').run(id);
}

// ── Timesheet status (stored per (employee, week)) ───────────────────

/** Stored status of a week, or the implicit 'draft' when no row exists. */
export function timesheetStatus(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
): TimesheetStatus {
  const row = db
    .prepare('SELECT status FROM timesheets WHERE employee_id = ? AND week_start = ?')
    .get(employeeId, weekStart) as { status: TimesheetStatus } | undefined;
  return row?.status ?? 'draft';
}

function assertWeekEditable(db: Database.Database, employeeId: number, weekStart: string): void {
  const status = timesheetStatus(db, employeeId, weekStart);
  if (status === 'draft') return;
  // A submitted week is being looked at: changing it now would have somebody
  // approve hours they never saw.
  throw new DomainError(
    409,
    status === 'approved'
      ? `The week of ${weekStart} is approved and locked`
      : `The week of ${weekStart} is submitted — withdraw it before changing its entries`,
  );
}

// ── Time entries ─────────────────────────────────────────────────────

interface EntryStored {
  id: number;
  employee_id: number;
  project_id: number;
  task_id: number | null;
  entry_date: string;
  minutes: number;
  billable: number;
  note: string | null;
  created_at: string;
  timer_started_at: string | null;
  timer_stopped_at: string | null;
  timer_capped: number;
}

/**
 * An entry with everything a reader sees of it, in one statement. Asking for
 * the project, person, task, rate and week of each entry on its own made the
 * summary of a year (30,000 entries) stop time tracking for everybody.
 */
const ENTRY_SQL = `
  SELECT te.*, p.name AS project_name, p.client, e.name AS employee_name, k.name AS task_name,
         ${RATE_SQL} AS rate_cents, COALESCE(ts.status, 'draft') AS timesheet_status
    FROM time_entries te
    JOIN projects p ON p.id = te.project_id
    JOIN employees e ON e.id = te.employee_id
    LEFT JOIN tasks k ON k.id = te.task_id
    LEFT JOIN timesheets ts ON ts.employee_id = te.employee_id AND ts.week_start = date(te.entry_date, '-6 days', 'weekday 1')`;

interface EntryJoined extends EntryStored {
  project_name: string;
  client: string | null;
  employee_name: string;
  task_name: string | null;
  rate_cents: number;
  timesheet_status: TimesheetStatus;
}

function toEntry(row: EntryJoined): TimeEntry {
  const billable = row.billable === 1;
  return {
    id: row.id,
    employee_id: row.employee_id,
    employee_name: row.employee_name,
    project_id: row.project_id,
    project_name: row.project_name,
    client: row.client,
    task_id: row.task_id,
    task_name: row.task_name,
    entry_date: row.entry_date,
    minutes: row.minutes,
    billable,
    note: row.note,
    billable_cents: billable ? billableCents(row.minutes, row.rate_cents) : 0,
    rate_cents: row.rate_cents,
    week_start: weekStartOf(row.entry_date),
    timesheet_status: row.timesheet_status,
    locked: row.timesheet_status === 'approved' || row.timesheet_status === 'submitted',
    created_at: row.created_at,
    timer: row.timer_started_at && row.timer_stopped_at ? { started_at: row.timer_started_at, stopped_at: row.timer_stopped_at, capped: row.timer_capped === 1 } : null,
  };
}

export function getEntry(db: Database.Database, id: number): TimeEntry {
  return toEntry(requireRow(db.prepare(`${ENTRY_SQL} WHERE te.id = ?`).get(id) as EntryJoined | undefined, 'Time entry'));
}

export interface EntryInput {
  employeeId: number;
  projectId: number;
  taskId: number | null;
  entryDate: string;
  minutes: number;
  /** Omit to inherit the project's billable_default. */
  billable: boolean | null;
  note: string | null;
  createdAt?: string;
  /** The app's own name for this entry (db.ts: idx_entries_client). */
  clientId?: string | null;
  /** Set by the timer: it was started while the project still ran, and the work was done. */
  projectMayBeArchived?: boolean;
}

/**
 * Resolve project/task references and the effective billable flag, or throw
 * 422/404. Nothing new is booked to an archived project; an entry it already
 * has (`staysOn`) can still be corrected.
 */
function resolveRefs(db: Database.Database, input: EntryInput, staysOn: number | null = null): { billable: boolean } {
  assertEmployed(db, input.employeeId, input.entryDate, 'entry_date');
  const project = db
    .prepare('SELECT billable_default, active FROM projects WHERE id = ?')
    .get(input.projectId) as { billable_default: number; active: number } | undefined;
  requireRow(project, 'Project');
  if (project!.active !== 1 && input.projectId !== staysOn && !input.projectMayBeArchived) {
    throw new DomainError(422, 'Validation failed', [{ field: 'project_id', message: 'The project is archived' }]);
  }
  if (input.taskId !== null) {
    const task = db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(input.taskId) as
      | { project_id: number }
      | undefined;
    requireRow(task, 'Task');
    if (task!.project_id !== input.projectId) {
      throw new DomainError(422, 'Validation failed', [
        { field: 'task_id', message: 'Task does not belong to the selected project' },
      ]);
    }
  }
  return { billable: input.billable ?? project!.billable_default === 1 };
}

/** Enforce the 24h/day cap across ALL of an (employee, date)'s entries. */
function assertDailyCap(
  db: Database.Database,
  employeeId: number,
  date: string,
  addingMinutes: number,
  excludeEntryId: number | null,
): void {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(minutes), 0) AS total FROM time_entries
       WHERE employee_id = ? AND entry_date = ? AND id IS NOT ?`,
    )
    .get(employeeId, date, excludeEntryId) as { total: number };
  const total = row.total + addingMinutes;
  if (total > MAX_MINUTES_PER_DAY) {
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'minutes',
        message: `Daily total would be ${total} min, over the 24h (1440 min) cap for ${date}`,
      },
    ]);
  }
}

/** The entry as it is now, for the history. */
const entryNow = (db: Database.Database, id: number): string => JSON.stringify(db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id));

function recordChange(db: Database.Database, change: { entryId: number; employeeId: number; action: TimeEntryChange['action']; before: string | null; after: string | null; actor: string }): void {
  db.prepare('INSERT INTO time_entry_events (entry_id, employee_id, action, before, after, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    change.entryId, change.employeeId, change.action, change.before, change.after, change.actor, nowIso(),
  );
}

/** What happened to one entry, oldest first — also after it is gone. */
export function entryChanges(db: Database.Database, entryId: number): TimeEntryChange[] {
  const rows = db.prepare('SELECT * FROM time_entry_events WHERE entry_id = ? ORDER BY id').all(entryId) as (Omit<TimeEntryChange, 'before' | 'after'> & { before: string | null; after: string | null })[];
  const read = (json: string | null) => (json === null ? null : (JSON.parse(json) as Record<string, unknown>));
  return rows.map((r) => ({ ...r, before: read(r.before), after: read(r.after) }));
}

/** The entry the app has already booked under this name, if it has. */
export function entryOfClient(db: Database.Database, employeeId: number, clientId: string): number | null {
  const row = db.prepare('SELECT id FROM time_entries WHERE employee_id = ? AND client_id = ?').get(employeeId, clientId) as { id: number } | undefined;
  return row?.id ?? null;
}

export function createEntry(db: Database.Database, input: EntryInput, actor: string): number {
  const { billable } = resolveRefs(db, input);
  return db.transaction(() => {
    assertWeekEditable(db, input.employeeId, weekStartOf(input.entryDate));
    assertDailyCap(db, input.employeeId, input.entryDate, input.minutes, null);
    const info = db
      .prepare(
        `INSERT INTO time_entries (employee_id, project_id, task_id, entry_date, minutes, billable, note, created_at, client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.employeeId,
        input.projectId,
        input.taskId,
        input.entryDate,
        input.minutes,
        billable ? 1 : 0,
        input.note,
        input.createdAt ?? nowIso(),
        input.clientId ?? null,
      );
    const id = Number(info.lastInsertRowid);
    recordChange(db, { entryId: id, employeeId: input.employeeId, action: 'create', before: null, after: entryNow(db, id), actor });
    return id;
  })();
}

/** Replace an entry. Refused (409) if either the old or new week is submitted or approved. */
export function updateEntry(db: Database.Database, id: number, input: EntryInput, actor: string): void {
  const existing = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as
    | EntryStored
    | undefined;
  requireRow(existing, 'Time entry');
  const { billable } = resolveRefs(db, input, existing!.project_id);
  db.transaction(() => {
    // Both the entry's current week and its target week must be unlocked:
    // you can neither pull an entry out of an approved week nor push one in.
    assertWeekEditable(db, existing!.employee_id, weekStartOf(existing!.entry_date));
    assertWeekEditable(db, input.employeeId, weekStartOf(input.entryDate));
    assertDailyCap(db, input.employeeId, input.entryDate, input.minutes, id);
    const before = entryNow(db, id);
    db.prepare(
      `UPDATE time_entries
       SET employee_id = ?, project_id = ?, task_id = ?, entry_date = ?, minutes = ?, billable = ?, note = ?
       WHERE id = ?`,
    ).run(
      input.employeeId,
      input.projectId,
      input.taskId,
      input.entryDate,
      input.minutes,
      billable ? 1 : 0,
      input.note,
      id,
    );
    // Filed under whom it was taken from; moved to somebody else, under them too.
    const change = { entryId: id, action: 'update' as const, before, after: entryNow(db, id), actor };
    recordChange(db, { ...change, employeeId: existing!.employee_id });
    if (input.employeeId !== existing!.employee_id) recordChange(db, { ...change, employeeId: input.employeeId });
  })();
}

export function deleteEntry(db: Database.Database, id: number, actor: string): void {
  const existing = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as
    | EntryStored
    | undefined;
  requireRow(existing, 'Time entry');
  assertWeekEditable(db, existing!.employee_id, weekStartOf(existing!.entry_date));
  db.transaction(() => {
    recordChange(db, { entryId: id, employeeId: existing!.employee_id, action: 'delete', before: entryNow(db, id), after: null, actor });
    db.prepare('DELETE FROM time_entries WHERE id = ?').run(id);
  })();
}

function entriesWhere(db: Database.Database, sql: string, params: unknown[]): TimeEntry[] {
  return (db.prepare(`${ENTRY_SQL} ${sql}`).all(...params) as EntryJoined[]).map(toEntry);
}

// ── Daily grid ───────────────────────────────────────────────────────

export function daySheet(db: Database.Database, employeeId: number, date: string): DaySheet {
  getEmployee(db, employeeId);
  const entries = entriesWhere(
    db,
    'WHERE te.employee_id = ? AND te.entry_date = ? ORDER BY te.id',
    [employeeId, date],
  );
  const weekStart = weekStartOf(date);
  const status = timesheetStatus(db, employeeId, weekStart);
  const totalMinutes = entries.reduce((s, e) => s + e.minutes, 0);
  const billableMinutes = entries.filter((e) => e.billable).reduce((s, e) => s + e.minutes, 0);
  return {
    employee_id: employeeId,
    date,
    week_start: weekStart,
    timesheet_status: status,
    locked: status !== 'draft',
    entries,
    total_minutes: totalMinutes,
    billable_minutes: billableMinutes,
    billable_cents: entries.reduce((s, e) => s + e.billable_cents, 0),
    remaining_minutes: Math.max(0, MAX_MINUTES_PER_DAY - totalMinutes),
  };
}

// ── Rollups (derived by query) ───────────────────────────────────────

function rollupByProject(entries: TimeEntry[]): ProjectRollup[] {
  const map = new Map<number, ProjectRollup>();
  for (const e of entries) {
    let r = map.get(e.project_id);
    if (!r) {
      r = {
        project_id: e.project_id,
        project_name: e.project_name,
        client: e.client,
        total_minutes: 0,
        billable_minutes: 0,
        billable_cents: 0,
        entry_count: 0,
      };
      map.set(e.project_id, r);
    }
    r.total_minutes += e.minutes;
    if (e.billable) r.billable_minutes += e.minutes;
    r.billable_cents += e.billable_cents;
    r.entry_count += 1;
  }
  return [...map.values()].sort((a, b) => b.total_minutes - a.total_minutes);
}

export interface RangeSummary {
  from: string;
  to: string;
  by_project: ProjectRollup[];
  by_employee: EmployeeRollup[];
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
}

/**
 * Per-project and per-employee rollups over an inclusive date range — any
 * range, so the database adds up and only the sums are read. Money is rounded
 * per entry, as `billableCents` rounds it.
 */
export function rangeSummary(db: Database.Database, from: string, to: string): RangeSummary {
  const parts = db
    .prepare(
      `SELECT project_id, project_name, client, employee_id, employee_name, SUM(minutes) AS total_minutes, SUM(minutes * billable) AS billable_minutes,
              SUM(CASE WHEN billable = 1 THEN CAST(ROUND(minutes * rate_cents / 60.0) AS INTEGER) ELSE 0 END) AS billable_cents, COUNT(*) AS entry_count
         FROM (SELECT te.minutes, te.billable, te.project_id, te.employee_id, p.name AS project_name, p.client, e.name AS employee_name, ${RATE_SQL} AS rate_cents
                 FROM time_entries te JOIN projects p ON p.id = te.project_id JOIN employees e ON e.id = te.employee_id
                WHERE te.entry_date BETWEEN ? AND ?)
        GROUP BY project_id, employee_id`,
    )
    .all(from, to) as (ProjectRollup & EmployeeRollup)[];
  const by_project = rollup(parts, (p) => p.project_id, ({ project_id, project_name, client }): ProjectRollup => ({ project_id, project_name, client, ...ZERO }));
  const by_employee = rollup(parts, (p) => p.employee_id, ({ employee_id, employee_name }): EmployeeRollup => ({ employee_id, employee_name, ...ZERO }));
  const total = (pick: (p: ProjectRollup) => number): number => by_project.reduce((sum, p) => sum + pick(p), 0);
  return {
    from,
    to,
    by_project: by_project.sort((a, b) => b.total_minutes - a.total_minutes || a.project_name.localeCompare(b.project_name)),
    by_employee: by_employee.sort((a, b) => b.total_minutes - a.total_minutes || a.employee_name.localeCompare(b.employee_name)),
    total_minutes: total((p) => p.total_minutes),
    billable_minutes: total((p) => p.billable_minutes),
    billable_cents: total((p) => p.billable_cents),
  };
}

const ZERO = { total_minutes: 0, billable_minutes: 0, billable_cents: 0, entry_count: 0 };

function rollup<P extends typeof ZERO, R extends typeof ZERO>(parts: P[], keyOf: (p: P) => number, start: (p: P) => R): R[] {
  const rows = new Map<number, R>();
  for (const p of parts) {
    const key = keyOf(p);
    const row = rows.get(key) ?? start(p);
    row.total_minutes += p.total_minutes;
    row.billable_minutes += p.billable_minutes;
    row.billable_cents += p.billable_cents;
    row.entry_count += p.entry_count;
    rows.set(key, row);
  }
  return [...rows.values()];
}

// ── Weekly timesheets & approval ─────────────────────────────────────

function weekEntries(db: Database.Database, employeeId: number, weekStart: string): TimeEntry[] {
  return entriesWhere(
    db,
    'WHERE te.employee_id = ? AND te.entry_date BETWEEN ? AND ? ORDER BY te.entry_date, te.id',
    [employeeId, weekStart, weekEndOf(weekStart)],
  );
}

export function timesheetRow(db: Database.Database, employeeId: number, weekStart: string): TimesheetRow {
  const entries = weekEntries(db, employeeId, weekStart);
  return {
    employee_id: employeeId,
    week_start: weekStart,
    week_end: weekEndOf(weekStart),
    status: timesheetStatus(db, employeeId, weekStart),
    total_minutes: entries.reduce((s, e) => s + e.minutes, 0),
    billable_minutes: entries.filter((e) => e.billable).reduce((s, e) => s + e.minutes, 0),
    billable_cents: entries.reduce((s, e) => s + e.billable_cents, 0),
    entry_count: entries.length,
  };
}

/** Every week an employee has activity in (entries OR a stored status), newest first. */
export function listTimesheets(db: Database.Database, employeeId: number): TimesheetRow[] {
  getEmployee(db, employeeId);
  const weeks = new Set<string>();
  const fromEntries = db
    .prepare('SELECT DISTINCT entry_date FROM time_entries WHERE employee_id = ?')
    .all(employeeId) as { entry_date: string }[];
  for (const r of fromEntries) weeks.add(weekStartOf(r.entry_date));
  const fromSheets = db
    .prepare('SELECT week_start FROM timesheets WHERE employee_id = ?')
    .all(employeeId) as { week_start: string }[];
  for (const r of fromSheets) weeks.add(r.week_start);
  return [...weeks]
    .sort((a, b) => (a < b ? 1 : -1))
    .map((w) => timesheetRow(db, employeeId, w));
}

function timesheetEvents(db: Database.Database, employeeId: number, weekStart: string): TimesheetEvent[] {
  const rows = db
    .prepare(
      `SELECT id, action, from_status, to_status, actor, note, created_at
       FROM timesheet_events WHERE employee_id = ? AND week_start = ? ORDER BY id`,
    )
    .all(employeeId, weekStart) as TimesheetEvent[];
  return rows;
}

export function timesheetDetail(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
): TimesheetDetail {
  const employee = getEmployee(db, employeeId);
  const row = timesheetRow(db, employeeId, weekStart);
  const entries = weekEntries(db, employeeId, weekStart);
  return {
    ...row,
    employee_name: employee.name,
    entries,
    by_project: rollupByProject(entries),
    events: timesheetEvents(db, employeeId, weekStart),
  };
}

/** Write the stored status and append the matching history event, atomically. */
function transition(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
  action: TimesheetAction,
  from: TimesheetStatus,
  to: TimesheetStatus,
  actor: string,
  note: string | null,
): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO timesheets (employee_id, week_start, status, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (employee_id, week_start) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
    ).run(employeeId, weekStart, to, nowIso());
    db.prepare(
      `INSERT INTO timesheet_events (employee_id, week_start, action, from_status, to_status, actor, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(employeeId, weekStart, action, from, to, actor, note, nowIso());
  })();
}

export function submitTimesheet(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
  actor: string,
): TimesheetDetail {
  getEmployee(db, employeeId);
  const status = timesheetStatus(db, employeeId, weekStart);
  if (status !== 'draft') {
    throw new DomainError(409, `Only a draft week can be submitted (current status: ${status})`);
  }
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM time_entries WHERE employee_id = ? AND entry_date BETWEEN ? AND ?')
    .get(employeeId, weekStart, weekEndOf(weekStart)) as { n: number };
  if (count.n === 0) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'week_start', message: 'Cannot submit a week with no time entries' },
    ]);
  }
  transition(db, employeeId, weekStart, 'submit', 'draft', 'submitted', actor, null);
  return timesheetDetail(db, employeeId, weekStart);
}

/** Take a submitted week back: `draft` again, by the person or whoever records for them. */
export function withdrawTimesheet(db: Database.Database, employeeId: number, weekStart: string, actor: string): TimesheetDetail {
  getEmployee(db, employeeId);
  const status = timesheetStatus(db, employeeId, weekStart);
  if (status !== 'submitted') throw new DomainError(409, `Only a submitted week can be withdrawn (current status: ${status})`);
  transition(db, employeeId, weekStart, 'withdraw', 'submitted', 'draft', actor, null);
  return timesheetDetail(db, employeeId, weekStart);
}

export function approveTimesheet(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
  actor: string,
  note: string | null,
): TimesheetDetail {
  getEmployee(db, employeeId);
  const status = timesheetStatus(db, employeeId, weekStart);
  if (status !== 'submitted') {
    throw new DomainError(409, `Only a submitted week can be approved (current status: ${status})`);
  }
  transition(db, employeeId, weekStart, 'approve', 'submitted', 'approved', actor, note);
  return timesheetDetail(db, employeeId, weekStart);
}

/** Reject a submitted week: it returns to `draft` and the rejection is recorded. */
export function rejectTimesheet(
  db: Database.Database,
  employeeId: number,
  weekStart: string,
  actor: string,
  note: string | null,
): TimesheetDetail {
  getEmployee(db, employeeId);
  const status = timesheetStatus(db, employeeId, weekStart);
  if (status !== 'submitted') {
    throw new DomainError(409, `Only a submitted week can be rejected (current status: ${status})`);
  }
  transition(db, employeeId, weekStart, 'reject', 'submitted', 'draft', actor, note);
  return timesheetDetail(db, employeeId, weekStart);
}
