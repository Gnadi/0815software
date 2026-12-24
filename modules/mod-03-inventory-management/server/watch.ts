import type Database from 'better-sqlite3';
import { ServiceError } from '@0815software/platform-clients';
import type { People, PersonEvent } from './people.js';

/**
 * The notification watcher (copy-in): reads what this module has APPENDED
 * since it last looked — its event logs are append-only — and turns the rows
 * that matter to someone into notifications (`server/inbox-rules.ts`). Plus,
 * once a minute, the checks that depend on the clock (an SLA about to break,
 * a deadline tomorrow).
 *
 * Reading the log rather than hooking every route is the point: a ticket can
 * arrive by the web form, by mail or by the mailbox poller, and all three
 * leave the same row behind. One reader catches them all, and a route added
 * next year is covered without anyone remembering to call anything.
 *
 * The position in each log is kept in `notify_cursors`, so a restart picks up
 * where it stopped and a fresh install starts at the end — never a flood of
 * last year's events.
 *
 * What a pass wants to tell is first written to `notify_outbox`, and leaves it
 * only when PS-03 has taken it: while PS-03 restarts, the positions move on but
 * nothing is lost. Every notification carries a key, so sending one twice (a
 * crash between PS-03's answer and the delete) tells nobody twice.
 */

/** News older than this is none any more; what still waits is in the inbox anyway. */
const OUTBOX_KEEP_MS = 3 * 24 * 3_600_000;

function ensureOutbox(db: Database.Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS notify_outbox (key TEXT PRIMARY KEY, event TEXT NOT NULL, created_at INTEGER NOT NULL)');
}

/**
 * Send what waits, oldest first. An outage ends the pass — the next one goes on
 * from there; what PS-03 refuses for what it says (422) would be refused every
 * time, so it is dropped and logged.
 */
export async function drainOutbox(db: Database.Database, deliver: (event: PersonEvent) => Promise<void>, nowMs: number): Promise<number> {
  ensureOutbox(db);
  const { changes: stale } = db.prepare('DELETE FROM notify_outbox WHERE created_at < ?').run(nowMs - OUTBOX_KEEP_MS);
  if (stale > 0) console.warn(`[watch] ${stale} notification(s) given up: not taken for three days`);
  const done = db.prepare('DELETE FROM notify_outbox WHERE key = ?');
  let sent = 0;
  for (const row of db.prepare('SELECT key, event FROM notify_outbox ORDER BY created_at, rowid LIMIT 500').all() as { key: string; event: string }[]) {
    try {
      await deliver(JSON.parse(row.event) as PersonEvent);
      sent += 1;
    } catch (err) {
      if (!(err instanceof ServiceError) || ![400, 413, 422].includes(err.status)) {
        console.warn('[watch] notifications wait, PS-03 or PS-01 did not take them:', err instanceof Error ? err.message : err);
        return sent;
      }
      console.warn(`[watch] notification ${row.key} refused:`, err.message);
    }
    done.run(row.key);
  }
  return sent;
}

export function ensureCursorTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS notify_cursors (stream TEXT PRIMARY KEY, last_id INTEGER NOT NULL)`);
}

/**
 * Hand every row of `table` after the saved position to `handle`, oldest
 * first, then move the position. On the very first read the position is set
 * to the newest row and nothing is handed over.
 */
export function consume<T extends { id: number }>(
  db: Database.Database,
  stream: string,
  table: string,
  handle: (row: T) => void,
  limit = 500,
): number {
  ensureCursorTable(db);
  const saved = db.prepare('SELECT last_id FROM notify_cursors WHERE stream = ?').get(stream) as { last_id: number } | undefined;
  if (!saved) {
    const max = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`).get() as { m: number }).m;
    db.prepare('INSERT INTO notify_cursors (stream, last_id) VALUES (?, ?)').run(stream, max);
    return 0;
  }
  const rows = db.prepare(`SELECT * FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`).all(saved.last_id, limit) as T[];
  for (const row of rows) handle(row);
  if (rows.length > 0) db.prepare('UPDATE notify_cursors SET last_id = ? WHERE stream = ?').run(rows[rows.length - 1]!.id, stream);
  return rows.length;
}

export type WatchStep = (db: Database.Database, people: People, nowMs: number) => void;

/** Run `step` now and every `everyMs`, only when notifications are configured. */
export function startWatch(db: Database.Database, people: People, step: WatchStep, everyMs = 60_000): () => void {
  if (!people.enabled) return () => {};
  ensureOutbox(db);
  const put = db.prepare('INSERT INTO notify_outbox (key, event, created_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING');
  const deliver = people.deliver;
  const queued: People = deliver ? { ...people, notify: (event) => void put.run(event.key, JSON.stringify(event), Date.now()) } : people;
  let sending = false;
  const run = () => {
    try {
      step(db, queued, Date.now());
    } catch (err) {
      console.warn('[watch] notification check failed:', err);
    }
    if (!deliver || sending) return;
    sending = true;
    void drainOutbox(db, deliver, Date.now())
      .catch((err) => console.warn('[watch] sending notifications failed:', err))
      .finally(() => {
        sending = false;
      });
  };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
