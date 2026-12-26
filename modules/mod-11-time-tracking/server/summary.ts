import type Database from 'better-sqlite3';
import { RATE_SQL } from './rates.js';
import {
  appliedFilters,
  SUMMARY_VERSION,
  type ContextFilter,
  type ModuleSummary,
  type SummaryContext,
  type SummaryItem,
} from '../shared/summary.js';
import { msg } from '../shared/i18n.js';
import { absentOn } from './leave.js';
import { accountsOverCap } from './flextime.js';
import { overdueCount } from './planning.js';
import { listProjects, rangeSummary, todayIso } from './tracking.js';
import type { TimesheetRow, TimesheetStatus } from '../shared/types.js';
import { billableCents, weekEndOf } from '../shared/time.js';

/**
 * What MOD-11 tells a shell about itself.
 *
 * Everything MOD-11-specific stays here: the consumer gets figures, short lists
 * and paths, and nothing about entries, weeks or how billable value is derived.
 * The numbers come from `rangeSummary` and `listTimesheets` — the same
 * functions the module's own screens read — so a widget cannot disagree with
 * the module.
 */

export const MODULE_ID = 'mod-11-time-tracking';

/**
 * The context this module can narrow by.
 *
 * `party` is deliberately absent: a project carries a free-text `client`, not a
 * PS-11 party, so there is no id to filter on. Claiming it and quietly ignoring
 * it is exactly what `context.applied` exists to prevent.
 */
const SUPPORTED: ContextFilter[] = ['from', 'to'];

const LIST_LIMIT = 8;

const STATUS_BADGES: Record<TimesheetStatus, string> = { draft: msg('DRAFT'), submitted: msg('SUBMITTED'), approved: msg('APPROVED') };

/** Hours, as this module's own screens render them. */
function hours(minutes: number): string {
  return (Math.round((minutes / 60) * 10) / 10).toFixed(1);
}

/**
 * The window a summary covers when the shell asks for no dates.
 *
 * Time is unbounded — every entry ever recorded is "all time" — and a tile
 * reading 12,480 h is a number nobody acts on. Thirty days back is the span the
 * module's own range view opens on, so an unfiltered widget agrees with what
 * someone sees when they click through it.
 */
function defaultWindow(today: string): { from: string; to: string } {
  const to = new Date(`${today}T00:00:00Z`);
  const from = new Date(to.getTime() - 29 * 86_400_000);
  return { from: from.toISOString().slice(0, 10), to: today };
}

function timesheetItem(row: TimesheetRow, employeeName: string): SummaryItem {
  return {
    id: `${row.employee_id}:${row.week_start}`,
    title: `${employeeName} · week of ${row.week_start}`,
    subtitle: `${hours(row.total_minutes)} h · ${hours(row.billable_minutes)} h billable`,
    badge: STATUS_BADGES[row.status],
    tone: row.status === 'approved' ? 'good' : row.status === 'submitted' ? 'warn' : 'neutral',
    at: row.week_start,
    href: `/#timesheets?employee=${row.employee_id}&week=${row.week_start}`,
  };
}

/**
 * Every submitted timesheet, oldest week first, with the figures
 * `timesheetRow` derives for it. Two queries for the whole queue: walking
 * `listTimesheets` per employee built every week anybody ever logged, at
 * several queries per entry, only to keep the submitted ones. Ties on a week
 * keep the order of that walk — employees by name.
 */
function pendingTimesheets(db: Database.Database): { row: TimesheetRow; name: string }[] {
  const sheets = db
    .prepare(
      `SELECT t.employee_id, t.week_start, e.name FROM timesheets t JOIN employees e ON e.id = t.employee_id
        WHERE t.status = 'submitted' ORDER BY t.week_start, e.name, e.id`,
    )
    .all() as { employee_id: number; week_start: string; name: string }[];
  // The entries of those weeks — the same rows weekEntries reads, Monday to
  // Sunday — with the rate their billable value is computed from, per entry.
  const entries = db
    .prepare(
      `SELECT t.employee_id, t.week_start, te.minutes, te.billable, ${RATE_SQL} AS rate_cents
         FROM timesheets t
         JOIN time_entries te ON te.employee_id = t.employee_id AND te.entry_date BETWEEN t.week_start AND date(t.week_start, '+6 days')
         JOIN projects p ON p.id = te.project_id
        WHERE t.status = 'submitted'`,
    )
    .all() as { employee_id: number; week_start: string; minutes: number; billable: number; rate_cents: number }[];
  const key = (employeeId: number, week: string) => `${employeeId}|${week}`;
  const rows = new Map<string, TimesheetRow>();
  const out = sheets.map((s) => {
    const row: TimesheetRow = {
      employee_id: s.employee_id,
      week_start: s.week_start,
      week_end: weekEndOf(s.week_start),
      status: 'submitted',
      total_minutes: 0,
      billable_minutes: 0,
      billable_cents: 0,
      entry_count: 0,
    };
    rows.set(key(s.employee_id, s.week_start), row);
    return { row, name: s.name };
  });
  for (const e of entries) {
    const row = rows.get(key(e.employee_id, e.week_start));
    if (!row) continue;
    const billable = e.billable === 1;
    row.total_minutes += e.minutes;
    if (billable) row.billable_minutes += e.minutes;
    row.billable_cents += billable ? billableCents(e.minutes, e.rate_cents) : 0;
    row.entry_count += 1;
  }
  return out;
}

export interface SummaryOptions {
  /** Injectable date "YYYY-MM-DD", so the default window is deterministic. */
  today?: string;
  /** Injectable wall clock for `generated_at`. */
  now?: () => Date;
}

export function moduleSummary(
  db: Database.Database,
  context: SummaryContext = {},
  options: SummaryOptions = {},
): ModuleSummary {
  const today = options.today ?? todayIso();
  const now = options.now ?? (() => new Date());

  // What this response was narrowed by. A filter counts as applied when it
  // RAN, not when it matched.
  const applied = appliedFilters(context, SUPPORTED);

  const window = defaultWindow(today);
  const from = context.from ?? window.from;
  const to = context.to ?? window.to;
  const range = rangeSummary(db, from, to);

  const projects = listProjects(db, false);

  const pending = pendingTimesheets(db);

  // A shell has no person behind it; counts only, so no absence reason shows.
  const overCap = accountsOverCap(db, today);
  const { n: leaveToDecide } = db.prepare("SELECT COUNT(*) AS n FROM leave_requests WHERE status = 'requested'").get() as { n: number };

  const billablePct =
    range.total_minutes === 0 ? null : Math.round((range.billable_minutes / range.total_minutes) * 100);

  return {
    summary_version: SUMMARY_VERSION,
    module: MODULE_ID,
    generated_at: now().toISOString(),
    tiles: [
      {
        key: 'hours',
        label: 'Hours logged',
        value: hours(range.total_minutes),
        unit: `h · ${from} → ${to}`,
        tone: 'neutral',
        href: '/#summary',
      },
      {
        key: 'billable_hours',
        label: 'Billable',
        value: hours(range.billable_minutes),
        unit: 'h',
        tone: 'good',
        href: '/#summary',
      },
      {
        key: 'billable_share',
        // A percentage of nothing is a figure a board would repeat all day.
        label: 'Billable share',
        value: billablePct === null ? '—' : `${billablePct} %`,
        unit: null,
        tone: 'neutral',
        href: '/#summary',
      },
      {
        key: 'pending_timesheets',
        label: 'Timesheets to approve',
        value: String(pending.length),
        unit: 'submitted',
        tone: pending.length > 0 ? 'warn' : 'good',
        href: '/#timesheets',
      },
      {
        key: 'absent_today',
        label: 'Absent today',
        value: String(absentOn(db, today)),
        unit: 'people',
        tone: 'neutral',
        href: '/#absences',
      },
      {
        key: 'leave_to_decide',
        label: 'Leave to decide',
        value: String(leaveToDecide),
        unit: 'requests',
        tone: leaveToDecide > 0 ? 'warn' : 'good',
        href: '/#absences',
      },
      {
        key: 'flex_over_cap',
        label: 'Overtime above cap',
        value: String(overCap),
        unit: 'people',
        tone: overCap > 0 ? 'warn' : 'good',
        href: '/#flex',
      },
      {
        key: 'overdue_tasks',
        label: 'Overdue tasks',
        value: String(overdueCount(db, today)),
        unit: 'open',
        tone: overdueCount(db, today) > 0 ? 'warn' : 'good',
        href: '/#projects',
      },
      {
        key: 'active_projects',
        label: 'Active projects',
        value: String(projects.length),
        unit: null,
        tone: 'neutral',
        href: '/#projects',
      },
    ],
    lists: [
      {
        key: 'awaiting_approval',
        label: 'Awaiting approval',
        items: pending.slice(0, LIST_LIMIT).map(({ row, name }) => timesheetItem(row, name)),
        href: '/#timesheets',
      },
    ],
    context: { supported: SUPPORTED, applied },
  };
}
