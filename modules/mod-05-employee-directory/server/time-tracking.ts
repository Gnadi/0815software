import type Database from 'better-sqlite3';
import type { LastDayReport } from '../shared/types.js';
import { TimeTrackingError, type PlatformHooks } from './platform.js';

/**
 * Telling MOD-11 Time Tracking when somebody's last day is, so that reminders,
 * flexitime and leave there end with it (its `left_on`).
 *
 * MOD-11 being away never fails the offboarding: the report is a row, written
 * in the transaction that changes the day (leaving.ts), sent afterwards and
 * again until it is answered. It says which event is to be told, not what is
 * in it — only the newest counts, and an answer to an older one is not taken
 * for it. MOD-11 is told the state, not a step, so a repeat does no harm.
 *
 * A refusal (hours are booked after the day) or an address nobody there
 * carries is shown to HR, and still asked again: the hours are corrected in
 * MOD-11, and nobody would think of coming back here. Hourly, and not for
 * ever — most people in a directory who are in no time tracking never will be.
 */

/** How often what is waiting is tried again. */
export const RETRY_MS = 5 * 60_000;
const ASK_AGAIN_MS = 60 * 60_000;
const GIVE_UP_MS = 30 * 24 * 60 * 60_000;
/** How long the person at the screen waits for MOD-11's answer before it is shown as waiting. */
const PATIENCE_MS = 3_000;

interface Due {
  employee_id: number;
  event_id: number;
  email: string;
  last_day: string | null;
  actor: string;
}

const DUE_SQL = `
  SELECT r.employee_id, r.event_id, e.email, v.last_day, v.actor
    FROM last_day_reports r
    JOIN employees e ON e.id = r.employee_id
    JOIN employment_events v ON v.id = r.event_id`;

export function reportOf(db: Database.Database, employeeId: number): LastDayReport | null {
  const row = db.prepare('SELECT state, problem, booked, booked_last, asked_at FROM last_day_reports WHERE employee_id = ?').get(employeeId);
  return (row as LastDayReport | undefined) ?? null;
}

/** One question to MOD-11, its answer written down. False when MOD-11 is not there at all. */
async function ask(db: Database.Database, tell: NonNullable<PlatformHooks['tellLastDay']>, due: Due): Promise<boolean> {
  const settle = (state: LastDayReport['state'], problem: string | null = null, booked: TimeTrackingError['booked'] = null) =>
    db
      .prepare('UPDATE last_day_reports SET state = ?, problem = ?, booked = ?, booked_last = ?, asked_at = ? WHERE employee_id = ? AND event_id = ?')
      .run(state, problem, booked?.what ?? null, booked?.last ?? null, new Date().toISOString(), due.employee_id, due.event_id);
  try {
    await tell({ email: due.email, lastDay: due.last_day, actor: due.actor });
    settle('told');
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const outcome = err instanceof TimeTrackingError ? err.outcome : 'unreachable';
    settle(outcome === 'refused' || outcome === 'unknown' ? outcome : 'waiting', message, err instanceof TimeTrackingError ? err.booked : null);
    // By number: the log outlives an erasure.
    if (outcome === 'unreachable' || outcome === 'failed') console.warn(`[mod-05] telling MOD-11 the last day of employee ${due.employee_id} failed:`, message);
    return outcome !== 'unreachable';
  }
}

const running = new WeakMap<Database.Database, Promise<void>>();

/** Tell what is due, or the one person named. Never throws; one run at a time, so an older day cannot overtake a newer. */
export function tellTimeTracking(db: Database.Database, platform: PlatformHooks, employeeId?: number, now = Date.now()): Promise<void> {
  const tell = platform.tellLastDay;
  // Not wired (yet): the rows wait, they cost nothing.
  if (!tell) return Promise.resolve();
  const run = async (): Promise<void> => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const due = (
      employeeId !== undefined
        ? db.prepare(`${DUE_SQL} WHERE r.employee_id = ?`).all(employeeId)
        : db
            .prepare(`${DUE_SQL} WHERE r.state = 'waiting' OR (r.state IN ('refused', 'unknown') AND r.asked_at <= ? AND v.at >= ?) ORDER BY r.asked_at, r.event_id`)
            .all(iso(now - ASK_AGAIN_MS), iso(now - GIVE_UP_MS))
    ) as Due[];
    // Away for one is away for all; anything else is that person's alone.
    for (const row of due) if (!(await ask(db, tell, row))) break;
  };
  const next = (running.get(db) ?? Promise.resolve()).then(run).catch((err) => console.warn('[mod-05] telling MOD-11 failed:', err));
  running.set(db, next);
  return next;
}

/** After a change on the screen: the answer if MOD-11 gives it soon, and no waiting for one that hangs. */
export async function tellSoon(db: Database.Database, platform: PlatformHooks, employeeId: number, patienceMs = PATIENCE_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([tellTimeTracking(db, platform, employeeId), new Promise<void>((done) => (timer = setTimeout(done, patienceMs)))]);
  clearTimeout(timer);
}

export function startTellingTimeTracking(db: Database.Database, platform: PlatformHooks, intervalMs = RETRY_MS): () => void {
  if (!platform.tellLastDay) return () => {};
  void tellTimeTracking(db, platform);
  const timer = setInterval(() => void tellTimeTracking(db, platform), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
