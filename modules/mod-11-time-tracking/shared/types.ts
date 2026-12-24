/**
 * Domain types shared between the Express API and the React client.
 * The single source of truth for the timesheet statuses lives here so
 * server and client can never disagree.
 */

/**
 * STORED weekly-timesheet status. Only three values ever hit the
 * database:
 *   draft      the default; entries fully editable
 *   submitted  handed in for review; awaiting a decision
 *   approved   signed off — its entries are LOCKED (edits/deletes → 409)
 * "rejected" is NOT a stored status: rejecting a submitted week returns
 * it to `draft` and records an append-only event, so a rejected week is
 * simply an editable draft again with a rejection in its history.
 */
import type { ProjectRate } from './rates.js';

export const TIMESHEET_STATUSES = ['draft', 'submitted', 'approved'] as const;
export type TimesheetStatus = (typeof TIMESHEET_STATUSES)[number];

/** Append-only status-event actions written on every transition. */
export const TIMESHEET_ACTIONS = ['submit', 'withdraw', 'approve', 'reject'] as const;
export type TimesheetAction = (typeof TIMESHEET_ACTIONS)[number];

/** One change to a time entry: the row before and after it, and who made it. */
export interface TimeEntryChange {
  id: number;
  entry_id: number;
  employee_id: number;
  action: 'create' | 'update' | 'delete';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  actor: string;
  created_at: string;
}

export interface Project {
  id: number;
  name: string;
  client: string | null;
  billable_default: boolean;
  /** Derived: the rate in force today. */
  rate_cents: number;
  /** Every rate it ever had, oldest first (shared/rates.ts). */
  rates: ProjectRate[];
  active: boolean;
  created_at: string;
  /** Derived: number of time entries booked against this project. */
  entry_count: number;
  /** Planned effort for the whole project; null: no budget. */
  budget_minutes: number | null;
  tasks: Task[];
}

export interface Task {
  id: number;
  project_id: number;
  name: string;
  active: boolean;
  /** Derived: number of time entries booked against this task. */
  entry_count: number;
  status: TaskStatus;
  assignee_id: number | null;
  assignee_name: string | null;
  due_date: string | null;
  estimate_minutes: number | null;
  milestone_id: number | null;
  description: string | null;
  /** Derived: the time booked against it. */
  spent_minutes: number;
}

export const TASK_STATUSES = ['todo', 'in_progress', 'review', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface Employee {
  id: number;
  name: string;
  email: string | null;
  /** Derived from today's work schedule: ISO weekdays worked, e.g. "12345" (Mon–Fri). */
  work_days: string;
  /** Derived from today's work schedule: the weekly target, null without a flexitime account — and for a colleague, whose contract it is. */
  weekly_minutes: number | null;
  /** The last day of employment, null while none is known — and for a colleague, whose business it is. */
  left_on: string | null;
  created_at: string;
  /** Derived: number of time entries booked by this employee. */
  entry_count: number;
}

export interface TimeEntry {
  id: number;
  employee_id: number;
  employee_name: string;
  project_id: number;
  project_name: string;
  client: string | null;
  task_id: number | null;
  task_name: string | null;
  entry_date: string;
  minutes: number;
  billable: boolean;
  note: string | null;
  /** Derived: round(minutes × rate_cents ÷ 60) when billable, else 0 — at the rate in force on entry_date. */
  billable_cents: number;
  rate_cents: number;
  /** Derived: Monday of the entry's week. */
  week_start: string;
  /** Derived: status of the (employee, week) timesheet — approved ⇒ locked. */
  timesheet_status: TimesheetStatus;
  locked: boolean;
  created_at: string;
  /** How the entry came from the timer, when it did: started, stopped, and whether it was capped. */
  timer: { started_at: string; stopped_at: string; capped: boolean } | null;
}

/** A day's worth of entries for the daily-entry grid. */
export interface DaySheet {
  employee_id: number;
  date: string;
  week_start: string;
  timesheet_status: TimesheetStatus;
  locked: boolean;
  entries: TimeEntry[];
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
  /** Minutes still bookable before hitting the 24h/day cap. */
  remaining_minutes: number;
}

export interface TimesheetEvent {
  id: number;
  action: TimesheetAction;
  from_status: TimesheetStatus;
  to_status: TimesheetStatus;
  actor: string;
  note: string | null;
  created_at: string;
}

/** One row of the per-employee timesheet list. */
export interface TimesheetRow {
  employee_id: number;
  week_start: string;
  week_end: string;
  status: TimesheetStatus;
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
  entry_count: number;
}

export interface TimesheetDetail extends TimesheetRow {
  employee_name: string;
  entries: TimeEntry[];
  /** Per-project rollup within the week. */
  by_project: ProjectRollup[];
  events: TimesheetEvent[];
}

/** A derived rollup line (per project or per employee). */
export interface ProjectRollup {
  project_id: number;
  project_name: string;
  client: string | null;
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
  entry_count: number;
}

export interface EmployeeRollup {
  employee_id: number;
  employee_name: string;
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
  entry_count: number;
}

export interface FieldError {
  field: string;
  message: string;
}

/** A CSV export profile as advertised to the client (export page). */
export interface ExportProfileInfo {
  name: string;
  description: string;
  scope: 'employee' | 'project' | 'entry';
  delimiter: string;
  columns: { header: string }[];
}

// ── Absences (server/leave.ts) ──────────────────────────────────────────

export const LEAVE_TYPES = ['vacation', 'sick', 'special', 'unpaid', 'comp_time'] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];
/** What a viewer without the right to see the reason gets instead of the type, whichever it is. */
export type ShownLeaveType = LeaveType | 'absent';

export const LEAVE_STATUSES = ['requested', 'approved', 'rejected', 'withdrawn'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];

export interface LeaveRequest {
  id: number;
  employee_id: number;
  employee_name: string;
  /** `absent` when the viewer is neither the person nor the office; then what follows about how it came about is null too. */
  type: ShownLeaveType;
  start_date: string;
  end_date: string;
  half_day: boolean;
  /** Working days it costs — derived from the dates, work days and holidays; for vacation, less the days of proven sickness. */
  days: number;
  note: string | null;
  status: LeaveStatus;
  created_by: string | null;
  created_at: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  /** May the viewer approve or reject it (`manage`, never their own)? */
  can_decide: boolean;
  /** May the viewer withdraw it (their own or `manage`, and not yet begun)? */
  can_withdraw: boolean;
  /** May the viewer shorten or cancel it after approval (`manage`, never their own)? */
  can_correct: boolean;
  /** Sick leave during vacation: null where that does not apply or the viewer may not know. */
  certificate: 'missing' | 'seen' | null;
  /** May the viewer confirm that a medical certificate was presented (`manage`, never their own)? */
  can_certify: boolean;
}

export interface LeaveEntitlement {
  id: number;
  employee_id: number;
  year: number;
  kind: 'allowance' | 'carryover' | 'adjustment';
  days: number;
  note: string | null;
  actor: string;
  created_at: string;
}

/** A year's vacation account — all derived. */
export interface LeaveBalance {
  employee_id: number;
  year: number;
  entitled: number;
  /** Approved vacation days in the year. */
  taken: number;
  /** Requested, not yet decided. */
  pending: number;
  /** entitled − taken. */
  remaining: number;
  /** remaining − pending: what a new request may still use. */
  free: number;
}

export interface LeaveSettings {
  country: 'AT' | 'DE';
  /** Regional and company days off (e.g. 24 and 31 December), on top of the statutory ones. */
  extra_holidays: { date: string; name: string }[];
  /** Flexitime above this is overtime — to pay out or take off. Null: no cap. */
  flex_cap_minutes: number | null;
  /** A balance below this is flagged. Null: no floor. */
  flex_floor_minutes: number | null;
  /** Days with more work than this are flagged in the flexitime account. */
  daily_max_minutes: number;
}

export interface CalendarDay {
  date: string;
  weekday: number;
  holiday: string | null;
}

export interface CalendarRow {
  employee_id: number;
  employee_name: string;
  absences: { date: string; type: ShownLeaveType; status: 'requested' | 'approved'; half: boolean }[];
}

// ── Working time and flexitime (server/schedules.ts, server/flextime.ts) ──

/** A working-time model from `valid_from` on — append-only, a change is a new row. */
export interface WorkSchedule {
  id: number;
  employee_id: number;
  valid_from: string;
  /** Null: no flexitime account under this schedule. */
  weekly_minutes: number | null;
  work_days: string;
  note: string | null;
  actor: string;
  created_at: string;
}

/** A schedule row that no longer counts, or one that took another away. */
export interface ScheduleCorrection extends WorkSchedule {
  removed: number;
}

export const FLEX_KINDS = ['opening', 'adjustment', 'payout'] as const;
export type FlexKind = (typeof FLEX_KINDS)[number];

export interface FlexEntry {
  id: number;
  employee_id: number;
  kind: FlexKind;
  /** Signed: a payout is negative — it leaves the account. */
  minutes: number;
  effective_date: string;
  note: string | null;
  actor: string;
  created_at: string;
}

/** One day of a flexitime account — all derived. */
export interface FlexDay {
  date: string;
  weekday: number;
  holiday: string | null;
  /** False before the account starts or under a schedule without a target. */
  tracked: boolean;
  /** The schedule's minutes for this weekday (0 on days off and holidays). */
  target: number;
  /** Target covered by an absence (vacation, sick, special, unpaid — not comp time). */
  credited: number;
  /** target − credited: what the day asks for. */
  due: number;
  worked: number;
  /** worked − due (0 on untracked days). */
  diff: number;
  absence: ShownLeaveType | null;
  absence_half: boolean;
  /** More worked than the daily maximum in the settings. */
  over_max: boolean;
}

export interface FlexMonth {
  month: string;
  due: number;
  worked: number;
  diff: number;
  /** Ledger rows dated in the month other than payouts (opening, corrections). */
  booked: number;
  /** Overtime paid out in the month, as a positive number of minutes. */
  paid_out: number;
  balance_end: number;
}

export interface FlexAccount {
  employee_id: number;
  employee_name: string;
  /** First day with a target; null: this person has no flexitime account. */
  start: string | null;
  as_of: string;
  balance: number;
  cap: number | null;
  floor: number | null;
  /** Overtime: the balance above the cap (0 under it, or without a cap). */
  over_cap: number;
  /** How far below the floor (0 above it). */
  under_floor: number;
  months: FlexMonth[];
}

// ── Planning (server/planning.ts) ──────────────────────────────────────

/** A task on the board, with what is derived about it today. */
export interface BoardTask extends Task {
  project_name: string;
  /** Past its due date and not done. */
  overdue: boolean;
  /** More time booked than estimated. */
  over_estimate: boolean;
  /** estimate − spent, never below 0; null without an estimate. */
  remaining_minutes: number | null;
  /** May the viewer move it across the board (manage, or assigned to them)? */
  can_move: boolean;
}

export interface Milestone {
  id: number;
  project_id: number;
  name: string;
  due_date: string;
  /** Derived: tasks attached, and how many are done. */
  task_count: number;
  done_count: number;
  /** Derived: every attached task is done (and there is at least one). */
  reached: boolean;
  /** Derived: past its date and not reached. */
  late: boolean;
}

/** Where a project stands — every figure derived from tasks and entries. */
export interface ProjectProgress {
  project_id: number;
  project_name: string;
  client: string | null;
  active: boolean;
  budget_minutes: number | null;
  /** Every minute booked on the project, with or without a task. */
  spent_minutes: number;
  estimate_minutes: number;
  /** Tasks per status. */
  counts: Record<TaskStatus, number>;
  overdue_tasks: number;
  late_milestones: number;
  /** The next milestone not yet reached, by date. */
  next_milestone: { name: string; due_date: string } | null;
}

export interface TaskEvent {
  id: number;
  task_id: number;
  from_status: TaskStatus;
  to_status: TaskStatus;
  actor: string;
  note: string | null;
  at: string;
}

// ── The timer, reminders and the person's own overview ─────────────────

/** A running timer. Its elapsed time is derived from `started_at`, never stored. */
export interface RunningTimer {
  employee_id: number;
  project_id: number;
  project_name: string;
  task_id: number | null;
  task_name: string | null;
  note: string | null;
  /** null: the project's default. */
  billable: boolean | null;
  started_at: string;
  started_by: string;
  elapsed_minutes: number;
}

export interface TimerStopResult {
  /** The entry the stop wrote; null when it ran under a minute. */
  entry: TimeEntry | null;
  minutes: number;
  /** Ended at local midnight or the daily maximum rather than when it was stopped. */
  capped: boolean;
  discarded: boolean;
}

export interface TimerSettings {
  /** Where the people work: what "today" and "midnight" mean for a timer and a reminder. */
  timezone: string;
  /** The PS-03 channel reminders go through. */
  channel: string;
  /** Remind whoever has not submitted last week, from this weekday and hour on. */
  week_reminder: { enabled: boolean; weekday: number; hour: number };
  /** Remind whoever has a timer running this long. */
  timer_reminder: { enabled: boolean; after_minutes: number };
}

export type ReminderKind = 'week_not_submitted' | 'timer_running';

export interface ReminderSent {
  id: number;
  kind: ReminderKind;
  employee_id: number;
  employee_name: string;
  ref: string;
  to_address: string;
  channel: string;
  sent_at: string;
}

/** "My area": one person's own figures, each derived by the function its own screen uses. */
export interface MyOverview {
  employee: { id: number; name: string };
  today: string;
  timer: RunningTimer | null;
  week: { week_start: string; minutes: number; status: TimesheetStatus };
  last_week: { week_start: string; minutes: number; status: TimesheetStatus };
  /** null: no flexitime account (no weekly target). */
  flex: { balance: number; over_cap: number; under_floor: number } | null;
  leave: LeaveBalance;
  pending_requests: number;
  next_absence: { type: string; start_date: string; end_date: string; status: string } | null;
  tasks: { open: number; overdue: number; next: BoardTask[] };
}
