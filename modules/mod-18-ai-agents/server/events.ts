import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { WorkflowClient } from '@0815software/platform-clients';
import { msg } from '../shared/i18n.js';
import { EVENT_SOURCES, eventTypeOf } from '../shared/events.js';
import type { Schedule } from '../shared/types.js';
import { DomainError, executionRow, runnableBy } from './agents.js';
import { addEvent, queueRun } from './runs.js';

/**
 * Agents started by an event (schedule kind `event`, docs/AI-AGENTS-PLAN.md
 * phase 3). A module's audit record goes to PS-07, PS-07 forwards it to PS-02
 * as `audit.<module>.<action>` with `{resource, at, ref}`, and PS-02 delivers
 * it here, signed, because this module subscribed for exactly the types its
 * executions wait for.
 *
 * - **Signed or nothing.** Each type has its own secret, made here and kept
 *   here, and PS-02 signs `subscription.<body>` with it; a delivery whose `X-Signature` does not match is refused, so
 *   knowing the address starts no run.
 * - **Once per event.** The run's slot is `event:<ref>` — the unique index
 *   that keeps a schedule from running twice (invariant 2) keeps a redelivered
 *   event from running twice too.
 * - **Bounded.** A busy module must not turn an agent into a loop that spends
 *   the budget: at most EVENT_RUNS_PER_DAY runs per execution in 24 hours.
 *   Past that one failed run says so, once a day, and the rest are dropped.
 * - **The event is a pointer, not data.** It names a record; the run reads
 *   it with its actions and its person's rights (invariant 6), so someone who
 *   cannot see the ticket learns nothing from being told it exists.
 */

export const EVENT_RUNS_PER_DAY = 20;

/**
 * PS-01's "this person left" (disabled or erased), relayed by PS-02. Not an
 * agent's trigger: when it arrives, the browser sign-ins this module asked
 * PS-05 to remember for the person are deleted at once instead of expiring
 * within 30 days (docs/AI-AGENTS-BROWSER.md § 6). It comes here, not to
 * PS-05, because PS-02 may only ring back into modules — never into another
 * service's internal routes.
 */
export const PERSON_LEFT = 'identity.person_left';

/** The part of the PS-02 client this needs — the tests answer it themselves. */
export type Subscriber = Pick<WorkflowClient, 'subscriptions' | 'subscribe' | 'unsubscribe'>;

export function eventSchema(db: Database.Database): void {
  db.exec(`
    -- One subscription at PS-02 per event type in use, with the secret its
    -- deliveries are signed with. Never shown, never sent anywhere else.
    CREATE TABLE IF NOT EXISTS event_subscriptions (
      event_type  TEXT    PRIMARY KEY,
      remote_id   INTEGER NOT NULL,
      secret      TEXT    NOT NULL,
      created_at  TEXT    NOT NULL
    );

    -- What started a run, for the run's prompt and its page.
    CREATE TABLE IF NOT EXISTS run_causes (
      run_id      INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      event_type  TEXT    NOT NULL,
      module      TEXT    NOT NULL,
      action      TEXT    NOT NULL,
      resource    TEXT    NOT NULL,
      at          TEXT    NOT NULL,
      ref         TEXT    NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS run_causes_no_update BEFORE UPDATE ON run_causes
      BEGIN SELECT RAISE(ABORT, 'run_causes is append-only'); END;
  `);
}

export interface RunCause {
  module: string;
  action: string;
  resource: string;
  at: string;
}

export function causeOf(db: Database.Database, runId: number): RunCause | null {
  return (db.prepare('SELECT module, action, resource, at FROM run_causes WHERE run_id = ?').get(runId) as RunCause | undefined) ?? null;
}

interface Waiting {
  id: number;
  schedule: string;
}

/** Executions waiting for an event, live ones only. */
function waiting(db: Database.Database): { id: number; schedule: Extract<Schedule, { kind: 'event' }>; type: string }[] {
  const rows = db.prepare("SELECT id, schedule FROM executions WHERE paused = 0 AND json_extract(schedule, '$.kind') = 'event'").all() as Waiting[];
  return rows.flatMap((r) => {
    const schedule = JSON.parse(r.schedule) as Extract<Schedule, { kind: 'event' }>;
    const type = eventTypeOf(schedule.module, schedule.action);
    return type ? [{ id: r.id, schedule, type }] : [];
  });
}

/**
 * Make PS-02's subscriptions match what the executions wait for: subscribe
 * the missing types, drop the ones nobody waits for any more, and subscribe
 * again what PS-02 lost (a restored database). Best-effort: the next tick
 * tries again.
 */
export async function syncSubscriptions(db: Database.Database, client: Subscriber, callbackUrl: string, always: readonly string[] = []): Promise<{ added: number; removed: number }> {
  const wanted = new Set([...waiting(db).map((w) => w.type), ...always]);
  const any = db.prepare('SELECT 1 FROM event_subscriptions LIMIT 1').get();
  // Nothing waits and nothing was subscribed: no call to PS-02 on every tick.
  if (wanted.size === 0 && !any) return { added: 0, removed: 0 };
  const remote = new Map((await client.subscriptions()).subscriptions.filter((s) => s.url === callbackUrl).map((s) => [s.event_type, s]));
  const local = db.prepare('SELECT event_type, remote_id, secret FROM event_subscriptions').all() as { event_type: string; remote_id: number; secret: string }[];
  let added = 0;
  let removed = 0;
  for (const type of wanted) {
    const mine = local.find((l) => l.event_type === type);
    if (mine && remote.get(type)?.id === mine.remote_id) continue;
    const secret = mine?.secret ?? randomBytes(32).toString('hex');
    const { subscription } = await client.subscribe({ event_type: type, url: callbackUrl, secret });
    db.prepare(
      'INSERT INTO event_subscriptions (event_type, remote_id, secret, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(event_type) DO UPDATE SET remote_id = excluded.remote_id',
    ).run(type, subscription.id, secret, new Date().toISOString());
    added += 1;
  }
  for (const [type, sub] of remote) {
    if (wanted.has(type)) continue;
    await client.unsubscribe(sub.id);
    db.prepare('DELETE FROM event_subscriptions WHERE event_type = ?').run(type);
    removed += 1;
  }
  return { added, removed };
}

function signatureMatches(body: string, secret: string, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  // PS-02 signs a subscriber's deliveries in their own domain (its webhooks.ts: signatureOf).
  const expected = createHmac('sha256', secret).update(`subscription.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/**
 * The person a signed `identity.person_left` names, or null when the body is
 * another type. A bad signature answers like any other: 401.
 */
export function personLeftOf(db: Database.Database, body: string, signature: string | undefined): string | null {
  let parsed: { event_type?: unknown; payload?: { email?: unknown } };
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed?.event_type !== PERSON_LEFT) return null;
  const sub = db.prepare('SELECT secret FROM event_subscriptions WHERE event_type = ?').get(PERSON_LEFT) as { secret: string } | undefined;
  if (!sub || !signatureMatches(body, sub.secret, signature)) throw new DomainError(401, 'Signature does not match');
  const email = parsed.payload?.email;
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new DomainError(422, 'Validation failed', [{ field: 'payload.email', message: 'must name the person' }]);
  return email.toLowerCase();
}

/** Queue a run for each execution waiting for this event. */
export function receiveEvent(db: Database.Database, body: string, signature: string | undefined, now = Date.now()): { queued: number; limited: number } {
  let parsed: { event_type?: unknown; payload?: { resource?: unknown; at?: unknown; ref?: unknown } };
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new DomainError(400, 'Not JSON');
  }
  const type = typeof parsed?.event_type === 'string' ? parsed.event_type : '';
  const sub = db.prepare('SELECT secret FROM event_subscriptions WHERE event_type = ?').get(type) as { secret: string } | undefined;
  // Unknown type and bad signature answer alike: a guess learns nothing.
  if (!sub || !signatureMatches(body, sub.secret, signature)) throw new DomainError(401, 'Signature does not match');
  const p = parsed.payload ?? {};
  const resource = typeof p.resource === 'string' ? p.resource.slice(0, 200) : '';
  const ref = typeof p.ref === 'string' && /^ps-07:\d+$/.test(p.ref) ? p.ref : '';
  const at = typeof p.at === 'string' && !Number.isNaN(Date.parse(p.at)) ? p.at : new Date(now).toISOString();
  if (!resource || !ref) throw new DomainError(422, 'Validation failed', [{ field: 'payload', message: 'needs resource and ref' }]);

  const since = new Date(now - 86_400_000).toISOString();
  let queued = 0;
  let limited = 0;
  for (const w of waiting(db).filter((x) => x.type === type)) {
    const execution = executionRow(db, w.id);
    if (!runnableBy(db, execution.agent_id, execution.person)) continue;
    const today = (db.prepare("SELECT COUNT(*) AS n FROM runs WHERE execution_id = ? AND trigger = 'event' AND created_at >= ? AND scheduled_for LIKE 'event:%'").get(w.id, since) as { n: number }).n;
    if (today >= EVENT_RUNS_PER_DAY) {
      // Said once a day, as a failed run the person sees; not once per event.
      const notice = queueRun(db, w.id, 'event', `event-limit:${new Date(now).toISOString().slice(0, 10)}`, 'event');
      if (notice) addEvent(db, notice.id, 'failed', 'event', msg(`More than ${EVENT_RUNS_PER_DAY} events in 24 hours — further ones are skipped until fewer arrive`));
      limited += 1;
      continue;
    }
    // With its cause or not at all: the event is not delivered to it a second time.
    const fresh = db.transaction(() => {
      const run = queueRun(db, w.id, 'event', `event:${ref}`, 'event');
      if (!run) return false; // delivered before
      db.prepare('INSERT INTO run_causes (run_id, event_type, module, action, resource, at, ref) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        run.id,
        type,
        w.schedule.module,
        w.schedule.action,
        resource,
        at,
        ref,
      );
      return true;
    })();
    if (fresh) queued += 1;
  }
  return { queued, limited };
}

/** For the form: what can start an agent here, and whether anything can. */
export function eventCatalogue(available: boolean) {
  return { available, sources: available ? EVENT_SOURCES : [] };
}
