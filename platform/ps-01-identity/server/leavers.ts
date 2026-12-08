import type Database from 'better-sqlite3';

/**
 * "This person left" as an event for PS-02 (docs/AI-AGENTS-BROWSER.md § 6):
 * when an account is disabled or erased, the services that keep something
 * for that person — PS-05's remembered browser sign-ins — hear of it and
 * delete it, instead of holding a leaver's cookies for up to 30 days.
 *
 * Written to an outbox in the same request as the status change and sent
 * from there: a PS-02 outage delays the event, it does not lose it, and it
 * never fails or slows the disabling itself. A row holds the email only
 * until PS-02 took it — then it is deleted, so an erased person's address
 * does not outlive the erasure here. The idempotency key is the row's id,
 * so a crash between sending and deleting delivers nothing twice.
 *
 * Only with WORKFLOW_URL: without it nothing is recorded, nothing leaves.
 */

export const PERSON_LEFT = 'identity.person_left';

export interface LeaverEvent {
  type: typeof PERSON_LEFT;
  payload: { org_slug: string; email: string; reason: 'disabled' | 'erased'; at: string };
  idempotency_key: string;
}

export type EmitLeaver = (event: LeaverEvent) => Promise<void>;

export function leaverSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS person_left_outbox (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      org_slug    TEXT NOT NULL,
      email       TEXT NOT NULL,
      reason      TEXT NOT NULL CHECK (reason IN ('disabled', 'erased')),
      created_at  TEXT NOT NULL
    );
  `);
}

export function recordLeaver(db: Database.Database, input: { orgSlug: string; email: string; reason: 'disabled' | 'erased'; at: string }): void {
  db.prepare('INSERT INTO person_left_outbox (org_slug, email, reason, created_at) VALUES (?, ?, ?, ?)').run(input.orgSlug, input.email.toLowerCase(), input.reason, input.at);
}

/** Send what is waiting, oldest first; stops at the first failure so order holds. Returns how many left. */
export async function leaverPass(db: Database.Database, emit: EmitLeaver, limit = 100): Promise<number> {
  const rows = db.prepare('SELECT * FROM person_left_outbox ORDER BY id LIMIT ?').all(limit) as {
    id: number;
    org_slug: string;
    email: string;
    reason: 'disabled' | 'erased';
    created_at: string;
  }[];
  const done = db.prepare('DELETE FROM person_left_outbox WHERE id = ?');
  let sent = 0;
  for (const row of rows) {
    await emit({ type: PERSON_LEFT, payload: { org_slug: row.org_slug, email: row.email, reason: row.reason, at: row.created_at }, idempotency_key: `ps-01:left:${row.id}` });
    done.run(row.id);
    sent += 1;
  }
  return sent;
}

/** POST to PS-02 with this service's own token; anything but 2xx is a failure. */
export function workflowLeaverEmitter(cfg: { url: string; serviceToken: string }, fetchImpl: typeof fetch = fetch): EmitLeaver {
  const endpoint = `${cfg.url.replace(/\/+$/, '')}/api/events`;
  return async (event) => {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Service-Token': cfg.serviceToken },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`PS-02 answered ${res.status}`);
  };
}

/** Drain every `everyMs`; one pass at a time, failures logged and retried next time. */
export function startLeaverPump(db: Database.Database, emit: EmitLeaver, everyMs = 10_000): () => void {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      while ((await leaverPass(db, emit)) === 100);
    } catch (err) {
      console.warn('[ps-01] telling PS-02 who left failed, retrying:', (err as Error).message);
    } finally {
      busy = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
