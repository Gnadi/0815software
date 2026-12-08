import type Database from 'better-sqlite3';
import type { WireMessage } from '@0815software/platform-clients';

/**
 * A run that waits for its person and hears nothing pauses
 * (docs/AI-AGENTS-BROWSER.md § 4b): it is not failed, its browser stays open,
 * and it gives up its place among the runs that may work at once. It goes on
 * where it stopped when its person gives the browser back or presses
 * "Fortsetzen" — as long as the browser still lives (PS-13's own limit,
 * BROWSER_MAX_MINUTES). If it does not, the run ends and a new one starts in
 * its place.
 *
 * What it needs to go on is kept here until then: the conversation so far
 * and the calls of the model's last turn not yet answered, the first of
 * them the one that waits. The same content as the run's steps; deleted the
 * moment the run goes on, or with the run's retention.
 */

/** A browser call whose wait ran out: what a resumed run waits on again. */
export interface BrowserPause {
  wait: number;
  session: number;
  text: string;
}

/** Thrown by a tool host when its person did not answer in time: the run pauses rather than goes on without. */
export class PauseRun extends Error {
  constructor(readonly pause: BrowserPause) {
    super('The run pauses until its person answers');
  }
}

/** Thrown by a tool host on resume when the browser is gone: the run starts again. */
export class BrowserGone extends Error {}

export interface PendingCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface PauseState {
  messages: WireMessage[];
  /** How many messages the model steps already recorded as their input. */
  sent: number;
  /** The model turn the pause came in. */
  turn: number;
  /** The unanswered calls of that turn; the first one waits. */
  calls: PendingCall[];
  /** The action name of the first call, as the run was offered it. */
  action: string;
  pause: BrowserPause;
}

export function pauseSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_pauses (
      run_id      INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      state       TEXT    NOT NULL,
      created_at  TEXT    NOT NULL
    );
  `);
}

export function savePause(db: Database.Database, runId: number, state: PauseState, at: string): void {
  db.prepare('INSERT INTO run_pauses (run_id, state, created_at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET state = excluded.state, created_at = excluded.created_at').run(
    runId,
    JSON.stringify(state),
    at,
  );
}

/** The paused state, taken: a run goes on from it once. */
export function takePause(db: Database.Database, runId: number): PauseState | null {
  const row = db.prepare('SELECT state FROM run_pauses WHERE run_id = ?').get(runId) as { state: string } | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM run_pauses WHERE run_id = ?').run(runId);
  return JSON.parse(row.state) as PauseState;
}

export function dropPause(db: Database.Database, runId: number): void {
  db.prepare('DELETE FROM run_pauses WHERE run_id = ?').run(runId);
}
