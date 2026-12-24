import type Database from 'better-sqlite3';
import type { FieldError } from '../shared/types.js';
import type { AuditInfo } from './platform.js';
import { isCalendarDay } from './request-errors.js';
import { BookedAfterError, DomainError, getEmployee, nowIso, updateEmployee } from './tracking.js';

/**
 * MOD-05 Employee Directory says when somebody's last working day is, or that
 * they stay after all (`last_day: null`). Its machine token has a scope that
 * opens this and nothing else (server/peer-callers.ts: `employment`).
 *
 * The two modules know a person by their e-mail address and nothing else, so
 * exactly one record has to carry it. None: 404 — and nobody is created; most
 * people in a directory may never record time. The day goes through the same
 * function as the Employees screen, with its refusal (409) when hours or
 * leave lie after it: what is booked is corrected here, by a person, and
 * `booked_after` tells the directory what it is waiting for.
 *
 * It names the state, not a step, so MOD-05 may repeat it.
 */

export const LAST_DAY_ROUTE = 'PUT /api/directory/last-day';

interface Answer {
  status: number;
  body: { left_on?: string | null; error?: string; details?: FieldError[]; matches?: number; booked_after?: { what: 'hours' | 'leave'; last: string } };
  /** For PS-07; absent when nothing changed. */
  event?: AuditInfo;
}

export function lastDayFromDirectory(db: Database.Database, input: Record<string, unknown>): Answer {
  const errors: FieldError[] = [];
  const text = (raw: unknown): string => (typeof raw === 'string' && raw.length <= 200 ? raw.trim() : '');
  const email = text(input.email);
  const actor = text(input.actor);
  const lastDay = input.last_day;
  if (email === '') errors.push({ field: 'email', message: 'email is required' });
  // "Every write names the person": MOD-05 knows who it was, its token does not say.
  if (actor === '') errors.push({ field: 'actor', message: 'actor is required: the person who entered the day in the directory' });
  // Left out is not "they stay": a caller that forgets the field would bring people back.
  if (lastDay !== null && !isCalendarDay(lastDay)) errors.push({ field: 'last_day', message: 'last_day is a date in YYYY-MM-DD format, or null' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);

  return db.transaction((): Answer => {
    const found = db.prepare('SELECT id FROM employees WHERE lower(email) = lower(?)').pluck().all(email) as number[];
    if (found.length === 0) return { status: 404, body: { error: 'Nobody in time tracking carries this address', matches: 0 } };
    if (found.length > 1) return { status: 409, body: { error: `${found.length} people in time tracking carry this address — only one may`, matches: found.length } };
    const person = getEmployee(db, found[0]!);
    if (person.left_on === lastDay) return { status: 200, body: { left_on: person.left_on } };
    try {
      updateEmployee(db, person.id, { name: person.name, email: person.email, leftOn: lastDay as string | null }, actor);
    } catch (err) {
      if (err instanceof BookedAfterError) return { status: 409, body: { error: err.message, booked_after: { what: err.what, last: err.last } } };
      throw err;
    }
    // Machine routes stand in front of the change log's gate (change-log.ts),
    // so the row is written here: under the person, and the route says that it
    // came from the directory.
    db.prepare('INSERT INTO change_log (at, actor, route, subject, fields) VALUES (?, ?, ?, ?, ?)').run(nowIso(), actor, LAST_DAY_ROUTE, String(person.id), JSON.stringify(['left_on']));
    return {
      status: 200,
      body: { left_on: lastDay as string | null },
      event: { actor, action: 'employee.last_day_set', resource: `employee:${person.id}`, metadata: { via: 'mod-05-employee-directory' } },
    };
  })();
}
