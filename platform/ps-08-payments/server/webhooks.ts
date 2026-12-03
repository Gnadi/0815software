import { createHmac, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';

/**
 * Inbound PSP webhooks: a secret per provider, a signature good once, and
 * nothing unverified kept.
 *
 * Both providers sign `${t}.${body}` and present `t=<unix>,v1=<hex>` — Stripe
 * in `Stripe-Signature` (its own scheme), the mock in `X-Signature`. The mock
 * used to sign the body alone, so a captured delivery replayed for ever; and
 * both verified against one shared secret, so the mock's key also forged
 * Stripe's. Each provider now has its own key (`webhookSecretFor`), a
 * timestamp more than five minutes off is refused, and an accepted signature
 * is held in `webhook_replay` until it could no longer verify, so a second
 * delivery of it is refused.
 */

export const WEBHOOK_PROVIDERS = ['stripe', 'mock'] as const;
export type WebhookProvider = (typeof WEBHOOK_PROVIDERS)[number];

/** How far a signed timestamp may be from this clock, either way. */
export const WEBHOOK_TOLERANCE_SEC = 300;
/** Stored deliveries older than this are dropped on the next one. */
export const WEBHOOK_EVENT_RETENTION_MS = 90 * 86_400_000;

/**
 * The key one provider's deliveries verify with: the operator's own
 * (`WEBHOOK_SECRET_STRIPE` — the `whsec_…` Stripe issues), else one derived
 * from `WEBHOOK_SECRET` under the provider's name, so no key verifies for two
 * providers. `printf 'webhook-secret:mock' | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET"`.
 */
export function webhookSecretFor(master: string, provider: string, overrides: Readonly<Record<string, string>> = {}): string {
  return overrides[provider] ?? createHmac('sha256', master).update(`webhook-secret:${provider}`).digest('hex');
}

/** `t=<unix>,v1=<hex hmac("t.body")>` — Stripe's scheme, and the mock's. */
export function signatureHeader(secret: string, rawBody: string, timestampSec: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

export type DeliveryVerdict =
  | { ok: true; replayKey: string; expiresAt: number }
  | { ok: false; reason: 'signature' | 'stale' };

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Judge one delivery. Never throws. Stripe may send several v1 while rolling a secret. */
export function verifyDelivery(secret: string, rawBody: string, header: string | undefined, nowMs: number): DeliveryVerdict {
  if (typeof header !== 'string') return { ok: false, reason: 'signature' };
  let t = NaN;
  const v1: string[] = [];
  for (const part of header.split(',')) {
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
  if (Math.abs(Math.floor(nowMs / 1000) - t) > WEBHOOK_TOLERANCE_SEC) return { ok: false, reason: 'stale' };
  return { ok: true, replayKey: `${t}.${match}`, expiresAt: (t + WEBHOOK_TOLERANCE_SEC) * 1000 };
}

/** Claim a verified signature: true the first time, false for a replay. */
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

/** Store a VERIFIED delivery, dropping those past retention on the way. */
export function storeWebhookEvent(
  db: Database.Database,
  opts: { provider: string; eventType: string | null; intentPublicId: string | null; payload: string; now: number },
): number {
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO webhook_events (provider, event_type, intent_public_id, signature_valid, payload, received_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(opts.provider, opts.eventType, opts.intentPublicId, opts.payload, nowIso(opts.now));
    db.prepare('DELETE FROM webhook_events WHERE received_at < ?').run(nowIso(opts.now - WEBHOOK_EVENT_RETENTION_MS));
    return Number(info.lastInsertRowid);
  })();
}
