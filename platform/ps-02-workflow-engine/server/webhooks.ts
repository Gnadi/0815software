import type Database from 'better-sqlite3';
import type { Delivery, DeliveryStatus, Webhook } from '../shared/types.js';
import { hmacSign, nowIso } from './auth.js';
import { nextBackoffMs } from './retry.js';
import { checkEgressTarget, egressFetch, enforceEgress, OPEN_EGRESS, type EgressPolicy, type ResolveHost } from './egress.js';

export interface WebhookRow {
  id: number;
  event_type: string;
  url: string;
  secret: string;
  active: number;
  owner: string | null;
  created_at: string;
}

export interface DeliveryRow {
  id: number;
  webhook_id: number;
  event_type: string;
  payload: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  response_status: number | null;
  created_at: string;
  updated_at: string;
}

export function mapWebhook(row: WebhookRow): Webhook {
  return {
    id: row.id,
    event_type: row.event_type,
    url: row.url,
    active: row.active === 1,
    owner: row.owner ?? null,
    created_at: row.created_at,
  };
}

export function mapDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    webhook_id: row.webhook_id,
    status: row.status as DeliveryStatus,
    attempts: row.attempts,
    next_attempt_at: row.next_attempt_at,
    last_error: row.last_error,
    response_status: row.response_status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * An admin's webhook is signed over the bare body, as it always was. A
 * service's own subscription is signed over `subscription.<body>`: the
 * subscriber verifies with code that also signs its own tokens, and a MAC
 * with a domain of its own can never be mistaken for one of those.
 */
export function signatureOf(hook: Pick<WebhookRow, 'owner' | 'secret'>, payload: string): string {
  return hmacSign(hook.owner ? `subscription.${payload}` : payload, hook.secret);
}

/** A minimal, injectable HTTP client so tests never touch the network. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number }>;

/**
 * Redirects are not followed: the egress check vetted `url`, not wherever a
 * 302 points next, so following one would let any receiver bounce a delivery
 * into the private network. A 3xx is simply a failed delivery. The timeout
 * keeps one receiver that never answers from holding the dispatch run — and
 * every delivery queued behind it — open indefinitely. The connection is
 * pinned to an address the policy approved (`egressFetch`), so a receiver's
 * DNS cannot answer public for the check and private for the connect.
 */
const WEBHOOK_TIMEOUT_MS = 10_000;

export function webhookFetch(egress: EgressPolicy = OPEN_EGRESS, resolveHost?: ResolveHost): FetchLike {
  const send = egressFetch(egress, resolveHost);
  return async (url, init) => {
    const res = await send(url, { ...init, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
    return { ok: res.ok, status: res.status };
  };
}

export const defaultFetch: FetchLike = webhookFetch();

/** Enqueue one delivery per active webhook subscribed to `eventType`. */
export function enqueueDeliveries(
  db: Database.Database,
  eventType: string,
  payload: unknown,
  now = Date.now(),
): number {
  const hooks = db
    .prepare('SELECT * FROM webhooks WHERE event_type = ? AND active = 1')
    .all(eventType) as WebhookRow[];
  const at = nowIso(now);
  const body = JSON.stringify({ event_type: eventType, payload });
  const stmt = db.prepare(
    `INSERT INTO webhook_deliveries
       (webhook_id, event_type, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
  );
  for (const hook of hooks) stmt.run(hook.id, eventType, body, at, at, at);
  return hooks.length;
}

export interface DispatchResult {
  delivered: number;
  failed: number;
  dead: number;
  /** True when another run was still in flight, so this call did nothing. */
  skipped: boolean;
}

/**
 * One dispatch run at a time, per process.
 *
 * A delivery is only marked attempted AFTER its HTTP call returns, so two
 * overlapping runs — the internal ticker and a `POST /api/tick`, or one slow
 * run and the next timer firing — both select the same due rows and deliver
 * every webhook twice. A call that arrives while a run is in flight is
 * skipped rather than queued: queueing let slow receivers stack one waiting
 * run per tick without bound, and the run in flight already covers the work.
 */
let dispatchRunning = false;

/**
 * Deliveries attempted per run. Bounds how long one run holds the slot (and
 * memory for the selected rows) after a backlog — say, a receiver that was
 * down for a day; the rest go out on the following ticks.
 */
export const DISPATCH_BATCH_SIZE = 100;

export interface DispatchOptions {
  /** Outbound target policy. Defaults to observe-only for library callers. */
  egress?: EgressPolicy;
  /** Injectable resolver so tests judge targets without touching DNS. */
  resolveHost?: ResolveHost;
  /** Overrides DISPATCH_BATCH_SIZE (tests). */
  batchSize?: number;
}

/** Without a `fetchImpl`, deliveries go out through `webhookFetch` under `options.egress`. */
export async function dispatch(
  db: Database.Database,
  fetchImpl: FetchLike | undefined,
  now = Date.now(),
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  if (dispatchRunning) return { delivered: 0, failed: 0, dead: 0, skipped: true };
  dispatchRunning = true;
  try {
    return await dispatchDue(db, fetchImpl, now, options);
  } finally {
    dispatchRunning = false;
  }
}

/** Attempt up to one batch of due deliveries, applying backoff / dead-lettering. */
async function dispatchDue(
  db: Database.Database,
  fetchImpl: FetchLike | undefined,
  now: number,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const egress = options.egress ?? OPEN_EGRESS;
  const send = fetchImpl ?? webhookFetch(egress, options.resolveHost);
  const at = nowIso(now);
  const due = db
    .prepare(
      `SELECT * FROM webhook_deliveries
       WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?
       ORDER BY id
       LIMIT ?`,
    )
    .all(at, options.batchSize ?? DISPATCH_BATCH_SIZE) as DeliveryRow[];

  const result: DispatchResult = { delivered: 0, failed: 0, dead: 0, skipped: false };

  for (const d of due) {
    const hook = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(d.webhook_id) as
      | WebhookRow
      | undefined;
    if (!hook) continue;
    const attempts = d.attempts + 1;

    // A refused target will not become allowed by waiting, so it is dead
    // lettered rather than retried — and the reason is recorded, because
    // "my webhook never fired" needs an answer an operator can act on.
    const verdict = await checkEgressTarget(hook.url, egress, options.resolveHost);
    if (!enforceEgress(verdict, egress, 'ps-02', hook.url)) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'dead', attempts = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      ).run(attempts, `refused by egress policy: ${verdict.reason ?? 'internal target'}`, at, d.id);
      result.dead++;
      continue;
    }

    let ok = false;
    let responseStatus: number | null = null;
    let error: string | null = null;
    try {
      const res = await send(hook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': signatureOf(hook, d.payload),
        },
        body: d.payload,
      });
      responseStatus = res.status;
      ok = res.ok;
      if (!ok) error = `HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    if (ok) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'delivered', attempts = ?, response_status = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(attempts, responseStatus, at, d.id);
      result.delivered++;
      continue;
    }

    const backoff = nextBackoffMs(attempts);
    if (backoff === null) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'dead', attempts = ?, response_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      ).run(attempts, responseStatus, error, at, d.id);
      result.dead++;
    } else {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'failed', attempts = ?, response_status = ?, last_error = ?,
             next_attempt_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(attempts, responseStatus, error, nowIso(now + backoff), at, d.id);
      result.failed++;
    }
  }

  return result;
}
