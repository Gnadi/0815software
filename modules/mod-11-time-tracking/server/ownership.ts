import type Database from 'better-sqlite3';
import { DomainError } from './tracking.js';
import type { AccessLevel } from '@0815software/platform-clients';

/**
 * Whose time a person may record — the one per-record rule in this module.
 *
 * `server/access.ts` answers "may this person write here at all"; it cannot
 * answer "may they write THIS row", because that depends on the row. So the
 * rule lives here, as one function every entry route calls, rather than as a
 * check scattered through the routes:
 *
 * - `manage` records, corrects and submits anyone's time — the office that
 *   approves the week also fixes it.
 * - `edit` records only its OWN time: the employee whose email is the signed-in
 *   identity (PS-01's email, compared case-insensitively). Someone with no
 *   employee record is told so rather than handed somebody else's sheet.
 * - `view` never reaches here; the policy has already refused the write.
 *
 * Standalone, the only login is the local admin, who manages — so nothing
 * changes for a single-user install.
 */

/** The employee this identity is, or null when no employee carries that email. */
export function employeeOf(db: Database.Database, actor: string): number | null {
  const row = db
    .prepare('SELECT id FROM employees WHERE email IS NOT NULL AND lower(email) = lower(?) ORDER BY id LIMIT 1')
    .get(actor) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * Is this record the signed-in person's own? Asked of the record rather than
 * through `employeeOf`: of two records with one address, that names only one.
 */
export function isSelf(db: Database.Database, actor: string, employeeId: number): boolean {
  return db.prepare('SELECT 1 FROM employees WHERE id = ? AND lower(email) = lower(?)').get(employeeId, actor) !== undefined;
}

/**
 * Refuse when `actor` would decide about, or book for, themselves: a week, an
 * absence, a claim, days on their leave account, hours on their flexitime one,
 * their contract hours. `manage` is trust in how one treats others; what it
 * gives oneself is somebody else's to give.
 */
export function assertNotSelf(db: Database.Database, actor: string, employeeId: number, what: string): void {
  if (isSelf(db, actor, employeeId)) throw new DomainError(403, `Nobody ${what} — somebody else with manage access has to`);
}

/** Refuse unless `actor` at `access` may record time for `employeeId`. */
export function assertMayRecordFor(
  db: Database.Database,
  actor: string,
  access: AccessLevel,
  employeeId: number,
): void {
  if (access === 'manage') return;
  const own = employeeOf(db, actor);
  if (own === null) {
    throw new DomainError(403, `No employee record carries ${actor} — ask a manager to add your email to it`);
  }
  if (own !== employeeId) throw new DomainError(403, 'You can only record your own time');
}

/**
 * Refuse unless `actor` at `access` may read `employeeId`'s hours — day and
 * week sheets, the flexitime account, the leave balance, the contract hours.
 * `view` is the level every employee needs to see their own; it says nothing
 * about a colleague's. The projects' own totals name nobody and stay open.
 */
export function assertMaySee(db: Database.Database, actor: string, access: AccessLevel, employeeId: number): void {
  if (access === 'manage' || employeeOf(db, actor) === employeeId) return;
  throw new DomainError(403, 'You can only see your own hours');
}

/**
 * May `actor` move a task across the board? `manage` plans and moves any task;
 * `edit` moves the tasks assigned to them — the person doing the work says
 * where it stands. Who does what (assigning) stays with `manage`, so an editor
 * cannot take over a colleague's task by moving it.
 */
export function mayMoveTask(db: Database.Database, actor: string, access: AccessLevel, assigneeId: number | null): boolean {
  return mayMoveTaskAs(access === 'edit' && assigneeId !== null ? employeeOf(db, actor) : null, access, assigneeId);
}

/** `mayMoveTask` with the actor's employee id already looked up — once for a whole board, not per card. */
export function mayMoveTaskAs(actorEmployeeId: number | null, access: AccessLevel, assigneeId: number | null): boolean {
  if (access === 'manage') return true;
  if (access !== 'edit' || assigneeId === null) return false;
  return actorEmployeeId === assigneeId;
}
