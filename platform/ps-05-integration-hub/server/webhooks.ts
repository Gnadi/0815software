import { createHmac, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import type { ProviderEntry } from './provider-registry.js';

/**
 * Inbound webhooks: who may post, how often the same delivery counts, and what
 * is kept.
 *
 * Three rules, each closing something the receiver used to leave open:
 *
 *  - **A secret per provider.** One secret signed for every provider, so the
 *    secret pasted into one provider's dashboard forged deliveries for all
 *    the others. Each provider now verifies with its own key: the operator's
 *    `WEBHOOK_SECRET_<PROVIDER>` (required for Stripe and Shopify, which issue
 *    their own), or else a key derived from `WEBHOOK_SECRET` under the
 *    provider's name — see `webhookSecretFor`.
 *  - **A signature is good once.** A signature over the body alone verifies
 *    forever, so a captured delivery could be posted again at will. The
 *    generic scheme now signs a timestamp with the body (`t=<unix>,v1=<hex
 *    hmac("t.body")>`, as Stripe does) and refuses one outside five minutes;
 *    every accepted signature is held in `webhook_replay` until it could no
 *    longer verify anyway, and a second delivery of it is refused.
 *  - **Nothing unverified is kept.** A payload whose signature failed used to
 *    be stored, up to the body limit, for ever — free storage for anyone who
 *    could reach the URL. A refusal is now only counted (metrics); what is
 *    kept is capped in size and per provider, and expires.
 *
 * GitHub and Shopify sign the body only, in schemes this service does not
 * choose. Their signatures are held for seven days, so a replay inside that
 * window is refused; past it, one verifies again. That limit is theirs.
 */

/** How far a signed timestamp may be from this clock, either way. */
export const WEBHOOK_TOLERANCE_SEC = 300;
/** How long a body-only signature (GitHub, Shopify) is remembered. */
export const UNTIMESTAMPED_REPLAY_MS = 7 * 86_400_000;
/** Stored deliveries older than this are dropped on the next one. */
export const WEBHOOK_EVENT_RETENTION_MS = 30 * 86_400_000;
/** At most this many stored deliveries per provider; the oldest go first. */
export const WEBHOOK_EVENTS_PER_PROVIDER = 10_000;
/** A larger body is refused (413) rather than stored. */
export const MAX_WEBHOOK_PAYLOAD_BYTES = 256 * 1024;

/**
 * The key one provider's deliveries are verified with: the operator's own for
 * that provider, else one derived from `WEBHOOK_SECRET` under the provider's
 * name. Derived keys differ per provider, so handing one to a provider (or a
 * sender) forges nothing for the others. Compute one with
 * `printf 'webhook-secret:<provider>' | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET"`.
 */
export function webhookSecretFor(master: string, provider: string, overrides: Readonly<Record<string, string>> = {}): string {
  return overrides[provider] ?? createHmac('sha256', master).update(`webhook-secret:${provider}`).digest('hex');
}

/** The body-only signature GitHub (`sha256=` hex) and Shopify (base64) send. */
export function expectedSignature(entry: ProviderEntry, secret: string, rawBody: string): string {
  const digest = createHmac('sha256', secret)
    .update(rawBody)
    .digest(entry.signature_encoding === 'base64' ? 'base64' : 'hex');
  return `${entry.signature_prefix}${digest}`;
}

/** `t=<unix>,v1=<hex>` over `${t}.${body}` — the generic scheme, and Stripe's. */
export function timestampedSignature(secret: string, rawBody: string, timestampSec: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export type DeliveryVerdict =
  | { ok: true; replayKey: string; expiresAt: number }
  | { ok: false; reason: 'signature' | 'stale' };

/** Judge one signed delivery. Never throws. Not for a provider with no scheme. */
export function verifyDelivery(
  entry: ProviderEntry,
  secret: string,
  rawBody: string,
  provided: string,
  nowMs: number,
): DeliveryVerdict {
  if (entry.signature_scheme === 'github' || entry.signature_scheme === 'shopify') {
    return same(provided, expectedSignature(entry, secret, rawBody))
      ? { ok: true, replayKey: provided, expiresAt: nowMs + UNTIMESTAMPED_REPLAY_MS }
      : { ok: false, reason: 'signature' };
  }
  // 'hmac-sha256' and 'stripe'. Stripe may send several v1 values while a
  // secret is being rolled; any one of them may match.
  let t = NaN;
  const v1: string[] = [];
  for (const part of provided.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't' && /^\d{1,12}$/.test(value)) t = Number(value);
    else if (key === 'v1') v1.push(value);
  }
  if (!Number.isSafeInteger(t) || v1.length === 0) return { ok: false, reason: 'signature' };
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const match = v1.find((candidate) => same(candidate, expected));
  if (match === undefined) return { ok: false, reason: 'signature' };
  // Judged after the MAC, so an unsigned guess learns nothing about the clock.
  if (Math.abs(Math.floor(nowMs / 1000) - t) > WEBHOOK_TOLERANCE_SEC) return { ok: false, reason: 'stale' };
  return { ok: true, replayKey: `${t}.${match}`, expiresAt: (t + WEBHOOK_TOLERANCE_SEC) * 1000 };
}

/**
 * Claim a verified signature. True the first time; false for a replay. Entries
 * whose signature could no longer verify are dropped on the way, so the table
 * holds at most a few minutes of generic deliveries and a week of body-only ones.
 */
export function claimDelivery(
  db: Database.Database,
  provider: string,
  verdict: { replayKey: string; expiresAt: number },
  nowMs: number,
): boolean {
  db.prepare('DELETE FROM webhook_replay WHERE expires_at < ?').run(nowMs);
  return (
    db
      .prepare('INSERT OR IGNORE INTO webhook_replay (provider, signature, expires_at) VALUES (?, ?, ?)')
      .run(provider, verdict.replayKey, verdict.expiresAt).changes === 1
  );
}

export function storeWebhookEvent(
  db: Database.Database,
  opts: { provider: string; eventType: string | null; signatureValid: boolean; payload: string; now: number },
): number {
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO webhook_events (provider, connection_id, event_type, signature_valid, payload, status, received_at)
         VALUES (?, NULL, ?, ?, ?, 'received', ?)`,
      )
      .run(opts.provider, opts.eventType, opts.signatureValid ? 1 : 0, opts.payload, nowIso(opts.now));
    // Bounded by age and by count, per provider: an unsigned provider's URL
    // takes posts from anyone, and must not become unbounded storage.
    db.prepare('DELETE FROM webhook_events WHERE provider = ? AND received_at < ?').run(
      opts.provider,
      nowIso(opts.now - WEBHOOK_EVENT_RETENTION_MS),
    );
    db.prepare(
      `DELETE FROM webhook_events WHERE provider = ? AND id <= (
         SELECT id FROM webhook_events WHERE provider = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    ).run(opts.provider, opts.provider, WEBHOOK_EVENTS_PER_PROVIDER);
    return Number(info.lastInsertRowid);
  })();
}
