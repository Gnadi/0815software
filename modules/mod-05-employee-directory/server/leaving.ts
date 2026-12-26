import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import type { Employee, EmployeeRow, EmploymentEvent } from '../shared/types.js';
import { assertNotErased, DomainError, getEmployeeRow, nowIso, todayIso } from './directory.js';
import { maySeePrivate } from './profile.js';

/**
 * Somebody leaves: their last working day is entered, corrected or taken back.
 *
 * - **The day is what is stored.** Whether somebody is offboarded follows from
 *   it (directory.ts: `statusSql`) — active up to and including the day,
 *   offboarded from the day after, without anybody or anything having to act.
 * - **Reports.** A manager who leaves today or has already left must have
 *   handed them over (409): tomorrow the chart would have a hole. For a day
 *   still ahead they need not have — notice is given months before a successor
 *   is known, and a refusal would only mean that HR enters it late. Whoever is
 *   not handed over by then stands at the top of the chart with the name of
 *   the manager who left.
 * - **History, append-only** (`employment_events`): which day, what it was
 *   before, who and when. Each entry is also what MOD-11 is told
 *   (time-tracking.ts), written in the same transaction.
 * - **Whose business it is.** A day still ahead is a notice nobody may have
 *   announced yet: HR and the person see it, colleagues do not.
 */

export function maySeeLastDay(access: AccessLevel, own: number | null, employee: Pick<Employee, 'id' | 'status'>): boolean {
  return maySeePrivate(access) || own === employee.id || employee.status === 'offboarded';
}

/** Records the change and marks it as not yet told to MOD-11. Run it inside a transaction. */
function setLastDay(db: Database.Database, row: EmployeeRow, lastDay: string | null, actor: string): void {
  db.prepare('UPDATE employees SET last_day = ? WHERE id = ?').run(lastDay, row.id);
  const event = db
    .prepare('INSERT INTO employment_events (employee_id, previous, last_day, actor, at) VALUES (?, ?, ?, ?, ?)')
    .run(row.id, row.last_day, lastDay, actor, nowIso());
  markWaiting(db, row.id, Number(event.lastInsertRowid));
}

function markWaiting(db: Database.Database, employeeId: number, eventId: number): void {
  db.prepare(
    `INSERT INTO last_day_reports (employee_id, event_id, state) VALUES (?, ?, 'waiting')
     ON CONFLICT (employee_id) DO UPDATE SET event_id = excluded.event_id, state = 'waiting', problem = NULL, booked = NULL, booked_last = NULL, asked_at = NULL`,
  ).run(employeeId, eventId);
}

function assertMayLeaveOn(row: EmployeeRow, lastDay: string): void {
  const today = todayIso();
  // Before the first day only for somebody who never came: they were to start later than today.
  if (lastDay < row.start_date && row.start_date <= today) {
    throw new DomainError(422, 'Validation failed', [{ field: 'last_day', message: `They started on ${row.start_date} — the last day cannot be before it` }]);
  }
  if (lastDay <= today && row.direct_reports > 0) {
    throw new DomainError(409, `Employee still has ${row.direct_reports} active direct report(s) — reassign them first`);
  }
}

export function offboardEmployee(db: Database.Database, id: number, lastDay: string, actor: string): void {
  db.transaction(() => {
    const row = getEmployeeRow(db, id);
    if (row.status === 'offboarded') throw new DomainError(409, 'Employee is already offboarded');
    if (row.last_day !== null) throw new DomainError(409, `Employee already leaves on ${row.last_day} — correct that day instead`);
    assertMayLeaveOn(row, lastDay);
    setLastDay(db, row, lastDay, actor);
  })();
}

/** The day was another one: entered wrongly, or agreed anew. False when it is that day already. */
export function correctLastDay(db: Database.Database, id: number, lastDay: string, actor: string): boolean {
  return db.transaction(() => {
    const row = getEmployeeRow(db, id);
    assertNotErased(row);
    if (row.last_day === null) throw new DomainError(409, 'Employee has no last day to correct — offboard them first');
    if (row.last_day === lastDay) return false;
    assertMayLeaveOn(row, lastDay);
    setLastDay(db, row, lastDay, actor);
    return true;
  })();
}

/** They stay, or come back. For somebody who was gone, a manager who left meanwhile is cleared. */
export function reactivateEmployee(db: Database.Database, id: number, actor: string): void {
  db.transaction(() => {
    const row = getEmployeeRow(db, id);
    if (row.last_day === null) throw new DomainError(409, 'Employee is already active');
    assertNotErased(row);
    if (row.status === 'offboarded' && row.manager_status === 'offboarded') db.prepare('UPDATE employees SET manager_id = NULL WHERE id = ?').run(id);
    setLastDay(db, row, null, actor);
  })();
}

export function employmentHistory(db: Database.Database, id: number): EmploymentEvent[] {
  return db.prepare('SELECT id, previous, last_day, actor, at FROM employment_events WHERE employee_id = ? ORDER BY id DESC').all(id) as EmploymentEvent[];
}

/** HR asks for MOD-11 to be told now — also for somebody who left before it was wired. */
export function tellAgain(db: Database.Database, id: number): void {
  db.transaction(() => {
    assertNotErased(getEmployeeRow(db, id));
    const latest = employmentHistory(db, id)[0];
    if (!latest) throw new DomainError(409, 'No last day was ever entered for this person — there is nothing to tell');
    markWaiting(db, id, latest.id);
  })();
}
