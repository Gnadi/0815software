import type Database from 'better-sqlite3';
import { isoWeekday } from '../shared/holidays.js';
import type { ScheduleCorrection, WorkSchedule } from '../shared/types.js';
import { DomainError, nowIso } from './tracking.js';

/**
 * Working-time models: from a date on, a person works these weekdays for so
 * many minutes a week.
 *
 * Kept as a dated history, not a field on the employee, because two derived
 * figures look back in time: what a day of leave cost, and what a day asked
 * for in the flexitime account. A part-timer who goes full-time in June must
 * not see January re-priced, so a change is a new row from its date, and every
 * past day is read against the schedule that held on it.
 *
 * A row entered WRONGLY is another matter: 20 hours typed for 40 never held.
 * It is corrected by a newer row for the same date, or taken away by one; the
 * old row stays in the table, and what is derived reads only the view
 * `work_schedules_in_force`.
 */

/** Without any schedule a person works Monday to Friday and has no flexitime account. */
export const DEFAULT_WORK_DAYS = '12345';

/** A person's schedules in force, oldest first. */
export function listSchedules(db: Database.Database, employeeId: number): WorkSchedule[] {
  return db.prepare('SELECT * FROM work_schedules_in_force WHERE employee_id = ? ORDER BY valid_from').all(employeeId) as WorkSchedule[];
}

/** Every row that was corrected or taken away, and the rows that took one away — who, when and why. */
export function scheduleCorrections(db: Database.Database, employeeId: number): ScheduleCorrection[] {
  return db
    .prepare('SELECT * FROM work_schedules WHERE employee_id = ? AND id NOT IN (SELECT id FROM work_schedules_in_force) ORDER BY valid_from, id')
    .all(employeeId) as ScheduleCorrection[];
}

/** The last day somebody is employed; null while no end is known. */
export function leftOn(db: Database.Database, employeeId: number): string | null {
  return (db.prepare('SELECT left_on FROM employees WHERE id = ?').get(employeeId) as { left_on: string | null } | undefined)?.left_on ?? null;
}

/** The schedule that holds on `date`, from a list ordered oldest first. */
export function scheduleOn(schedules: readonly WorkSchedule[], date: string): WorkSchedule | null {
  let found: WorkSchedule | null = null;
  for (const s of schedules) {
    if (s.valid_from > date) break;
    found = s;
  }
  return found;
}

/** Does the person work on `date` (holidays aside)? */
export function worksOn(schedules: readonly WorkSchedule[], date: string): boolean {
  return (scheduleOn(schedules, date)?.work_days ?? DEFAULT_WORK_DAYS).includes(String(isoWeekday(date)));
}

/**
 * The minutes a schedule asks for on a weekday: the weekly target spread over
 * the work days. Minutes that do not divide evenly go one each to the first
 * work days of the week, so a week adds up to its target exactly — 37.5 h on
 * four days is 563 + 563 + 562 + 562, not 4 × 562.5 rounded.
 */
export function dailyTarget(schedule: WorkSchedule | null, weekday: number): number {
  if (!schedule || schedule.weekly_minutes === null) return 0;
  const index = schedule.work_days.indexOf(String(weekday));
  if (index < 0) return 0;
  const n = schedule.work_days.length;
  return Math.floor(schedule.weekly_minutes / n) + (index < schedule.weekly_minutes % n ? 1 : 0);
}

export interface ScheduleInput {
  validFrom: string;
  weeklyMinutes: number | null;
  workDays: string;
  note: string | null;
  /** The row for this date was wrong and is replaced; without it a second one is a conflict. */
  correct?: boolean;
}

function insert(db: Database.Database, employeeId: number, input: ScheduleInput, removed: 0 | 1, actor: string): number {
  return Number(
    db
      .prepare('INSERT INTO work_schedules (employee_id, valid_from, weekly_minutes, work_days, note, actor, created_at, removed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(employeeId, input.validFrom, input.weeklyMinutes, input.workDays, input.note, actor, nowIso(), removed).lastInsertRowid,
  );
}

function inForceFrom(db: Database.Database, employeeId: number, validFrom: string): WorkSchedule | undefined {
  if (!db.prepare('SELECT 1 FROM employees WHERE id = ?').get(employeeId)) throw new DomainError(404, 'Employee not found');
  return db.prepare('SELECT * FROM work_schedules_in_force WHERE employee_id = ? AND valid_from = ?').get(employeeId, validFrom) as WorkSchedule | undefined;
}

export function addSchedule(db: Database.Database, employeeId: number, input: ScheduleInput, actor: string): WorkSchedule {
  return db.transaction((): WorkSchedule => {
    const existing = inForceFrom(db, employeeId, input.validFrom);
    if (existing && !input.correct) {
      throw new DomainError(409, `A schedule already starts on ${input.validFrom} — correct that one if it is wrong, or add the change from another date`);
    }
    if (!existing && input.correct) throw new DomainError(404, `No schedule starts on ${input.validFrom}`);
    if (existing && !input.note) throw new DomainError(422, 'Validation failed', [{ field: 'note', message: 'A correction says why' }]);
    const id = insert(db, employeeId, input, 0, actor);
    return db.prepare('SELECT * FROM work_schedules_in_force WHERE id = ?').get(id) as WorkSchedule;
  })();
}

/** Take away a schedule entered from the wrong date. */
export function removeSchedule(db: Database.Database, employeeId: number, validFrom: string, note: string | null, actor: string): void {
  db.transaction(() => {
    const existing = inForceFrom(db, employeeId, validFrom);
    if (!existing) throw new DomainError(404, `No schedule starts on ${validFrom}`);
    if (!note) throw new DomainError(422, 'Validation failed', [{ field: 'note', message: 'A correction says why' }]);
    insert(db, employeeId, { validFrom, weeklyMinutes: existing.weekly_minutes, workDays: existing.work_days, note }, 1, actor);
  })();
}
