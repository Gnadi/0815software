/**
 * An inbound webhook is good once, for one provider, and only a verified one
 * is kept.
 *
 * Regression cover for a receiver that signed the body alone with ONE secret
 * shared by every provider — so a captured delivery replayed forever, and the
 * secret given to one provider forged deliveries for all of them — and that
 * stored every payload it was sent, valid or not, for good.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { loadKey } from '../server/crypto.js';
import { providerEntry } from '../server/provider-registry.js';
import {
  expectedSignature,
  timestampedSignature,
  webhookSecretFor,
  WEBHOOK_EVENTS_PER_PROVIDER,
  WEBHOOK_TOLERANCE_SEC,
} from '../server/webhooks.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};
const MASTER = 'whsec-master';
const STRIPE_OWN = 'whsec_from_the_stripe_dashboard';
const START = Date.parse('2026-12-01T10:00:00Z');

let db: Database.Database;
let app: Express;
let clock: number;

beforeEach(() => {
  db = openDb(':memory:');
  clock = START;
  app = createApp({
    db,
    auth,
    encryptionKey: loadKey('11'.repeat(32)),
    webhookSecret: MASTER,
    webhookSecrets: { stripe: STRIPE_OWN },
    now: () => clock,
  });
});

const sec = (): number => Math.floor(clock / 1000);
const stored = (): number => (db.prepare('SELECT COUNT(*) AS n FROM webhook_events').get() as { n: number }).n;
const rejectedMetric = async (): Promise<number> => {
  const text = (await request(app).get('/api/metrics')).text;
  return Number(/integration_webhooks_rejected\{service="ps-05"\} (\d+)/.exec(text)?.[1]);
};
const post = (provider: string, header: string, signature: string, payload: string) =>
  request(app)
    .post(`/api/webhooks/${provider}`)
    .set(header, signature)
    .set('content-type', 'application/json')
    .send(payload);

describe('the generic timestamped scheme', () => {
  const payload = JSON.stringify({ type: 'invoice.paid', id: 'evt_1' });

  it('accepts a fresh delivery once and refuses its replay', async () => {
    const signature = timestampedSignature(webhookSecretFor(MASTER, 'rest'), payload, sec());
    expect((await post('rest', 'x-signature', signature, payload)).status).toBe(202);
    clock += 30_000;
    const replay = await post('rest', 'x-signature', signature, payload);
    expect(replay.status).toBe(409);
    expect(stored()).toBe(1);
  });

  it('refuses a signature whose timestamp is outside the tolerance', async () => {
    const old = timestampedSignature(webhookSecretFor(MASTER, 'rest'), payload, sec() - WEBHOOK_TOLERANCE_SEC - 1);
    const res = await post('rest', 'x-signature', old, payload);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/tolerance/);
    const future = timestampedSignature(webhookSecretFor(MASTER, 'rest'), payload, sec() + WEBHOOK_TOLERANCE_SEC + 1);
    expect((await post('rest', 'x-signature', future, payload)).status).toBe(403);
    expect(stored()).toBe(0);
  });

  it('refuses the old body-only form, which replayed forever', async () => {
    const bodyOnly = expectedSignature(providerEntry('rest')!, webhookSecretFor(MASTER, 'rest'), payload);
    expect((await post('rest', 'x-signature', bodyOnly, payload)).status).toBe(403);
  });
});

describe('a secret per provider', () => {
  const payload = JSON.stringify({ id: 'evt_2' });

  it('refuses a delivery signed with another provider’s secret', async () => {
    const forRest = timestampedSignature(webhookSecretFor(MASTER, 'rest'), payload, sec());
    expect((await post('graphql', 'x-signature', forRest, payload)).status).toBe(403);
    // …and the master secret itself verifies for nobody.
    expect((await post('rest', 'x-signature', timestampedSignature(MASTER, payload, sec()), payload)).status).toBe(403);
  });

  it('verifies Stripe with the secret Stripe issued, in Stripe’s own scheme', async () => {
    const derived = timestampedSignature(webhookSecretFor(MASTER, 'stripe'), payload, sec());
    expect((await post('stripe', 'stripe-signature', derived, payload)).status).toBe(403);
    const own = timestampedSignature(STRIPE_OWN, payload, sec());
    expect((await post('stripe', 'stripe-signature', own, payload)).status).toBe(202);
    expect((await post('stripe', 'stripe-signature', own, payload)).status).toBe(409);
  });

  it('remembers a body-only (GitHub) signature, so its replay is refused too', async () => {
    const entry = providerEntry('github')!;
    const signature = expectedSignature(entry, webhookSecretFor(MASTER, 'github'), payload);
    expect((await post('github', entry.signature_header!, signature, payload)).status).toBe(202);
    clock += 86_400_000;
    expect((await post('github', entry.signature_header!, signature, payload)).status).toBe(409);
  });
});

describe('what is kept', () => {
  it('stores nothing that failed verification, and counts it instead', async () => {
    const payload = JSON.stringify({ forged: true });
    expect(await rejectedMetric()).toBe(0);
    await post('rest', 'x-signature', `t=${sec()},v1=${'0'.repeat(64)}`, payload).expect(403);
    await post('github', 'x-hub-signature-256', 'sha256=deadbeef', payload).expect(403);
    await request(app).post('/api/webhooks/rest').set('content-type', 'application/json').send(payload).expect(401);
    expect(stored()).toBe(0);
    expect(await rejectedMetric()).toBe(3);
  });

  it('refuses an oversized payload rather than storing it', async () => {
    const big = JSON.stringify({ blob: 'x'.repeat(300 * 1024) });
    await request(app).post('/api/webhooks/google').set('content-type', 'application/json').send(big).expect(413);
    expect(stored()).toBe(0);
  });

  it('expires stored deliveries and caps them per provider', async () => {
    await request(app).post('/api/webhooks/google').set('content-type', 'application/json').send({ n: 1 }).expect(202);
    clock += 31 * 86_400_000;
    await request(app).post('/api/webhooks/google').set('content-type', 'application/json').send({ n: 2 }).expect(202);
    expect(stored()).toBe(1);

    const insert = db.prepare(
      "INSERT INTO webhook_events (provider, connection_id, event_type, signature_valid, payload, status, received_at) VALUES ('google', NULL, NULL, 0, '{}', 'received', ?)",
    );
    const at = new Date(clock).toISOString();
    db.transaction(() => {
      for (let i = 0; i < WEBHOOK_EVENTS_PER_PROVIDER + 5; i++) insert.run(at);
    })();
    await request(app).post('/api/webhooks/google').set('content-type', 'application/json').send({ n: 3 }).expect(202);
    expect(stored()).toBe(WEBHOOK_EVENTS_PER_PROVIDER);
  });
});
