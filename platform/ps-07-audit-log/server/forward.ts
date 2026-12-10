import type Database from 'better-sqlite3';

/**
 * Module activity as events for PS-02 (docs/AI-AGENTS-PLAN.md, phase 3:
 * agents started by an event). Every module already reports each write here,
 * with the module sealed in as `metadata.caller`; forwarding that record
 * makes "a ticket was created" an event in every module at once, without
 * teaching seventeen modules to emit anything.
 *
 * What leaves is deliberately little: which module, which action, which
 * resource and when — `audit.<module>.<action>` with `{resource, at, ref}`. Never
 * the actor, never before/after: whoever reacts reads the record itself, with
 * the rights of whoever it acts for. Only modules' records are forwarded; a
 * service's own entries are its business.
 *
 * Reading the log from a cursor rather than hooking the insert is the point:
 * an outage of PS-02 delays events, it does not lose them, and it never
 * slows or fails the write that is being audited. The idempotency key is the
 * record's id, so sending one twice (a crash before the cursor moved) starts
 * nothing twice. A fresh install starts at the end of the log — never a
 * flood of last year's activity.
 */

export interface ForwardEvent {
  type: string;
  payload: { resource: string; at: string; ref: string };
  idempotency_key: string;
}

export type Emit = (event: ForwardEvent) => Promise<void>;

const CURSOR = 'forward_cursor';
/** PS-02 takes an event type of at most this many characters. */
const MAX_TYPE = 120;
const ACTION = /^[A-Za-z0-9_.:-]+$/;

interface Row {
  id: number;
  action: string;
  resource: string;
  metadata: string;
  recorded_at: string;
}

/** The event a record becomes, or null for one that is not a module's (or cannot be named). */
export function eventOf(row: Row): ForwardEvent | null {
  let caller: unknown;
  try {
    caller = (JSON.parse(row.metadata) as { caller?: unknown }).caller;
  } catch {
    return null;
  }
  if (typeof caller !== 'string' || !caller.startsWith('module:')) return null;
  const type = `audit.${caller.slice('module:'.length)}.${row.action}`;
  if (!ACTION.test(row.action) || type.length > MAX_TYPE) return null;
  const ref = `ps-07:${row.id}`;
  // The ref travels in the payload too: a subscriber is delivered the payload, not the key.
  return { type, payload: { resource: row.resource, at: row.recorded_at, ref }, idempotency_key: ref };
}

/**
 * Send what was recorded since the last pass, oldest first. Stops at the
 * first failure and keeps its place, so the next pass starts there.
 * Returns how many records it moved past.
 */
export async function forwardPass(db: Database.Database, emit: Emit, limit = 200): Promise<number> {
  const saved = db.prepare('SELECT value FROM audit_meta WHERE key = ?').get(CURSOR) as { value: string } | undefined;
  if (!saved) {
    const max = (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_events').get() as { m: number }).m;
    db.prepare('INSERT INTO audit_meta (key, value) VALUES (?, ?)').run(CURSOR, String(max));
    return 0;
  }
  const rows = db.prepare('SELECT id, action, resource, metadata, recorded_at FROM audit_events WHERE id > ? ORDER BY id LIMIT ?').all(Number(saved.value), limit) as Row[];
  const move = db.prepare('UPDATE audit_meta SET value = ? WHERE key = ?');
  let moved = 0;
  for (const row of rows) {
    const event = eventOf(row);
    if (event) await emit(event);
    move.run(String(row.id), CURSOR);
    moved += 1;
  }
  return moved;
}

/** POST each event to PS-02 with this service's own token; anything but 2xx is a failure. */
export function workflowEmitter(cfg: { url: string; serviceToken: string }, fetchImpl: typeof fetch = fetch): Emit {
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

/** Forward every `everyMs`; one pass at a time, failures logged and retried next time. */
export function startForwarding(db: Database.Database, emit: Emit, everyMs = 5_000): () => void {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      // Keep going while there is a backlog, so a long outage drains promptly.
      while ((await forwardPass(db, emit)) === 200);
    } catch (err) {
      console.warn('[ps-07] forwarding to PS-02 failed, retrying:', (err as Error).message);
    } finally {
      busy = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
