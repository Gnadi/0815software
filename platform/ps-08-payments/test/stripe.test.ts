import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
import { openDb } from '../server/db.js';
import { createIntent } from '../server/payments.js';
import { readStripeEvent, STRIPE_VERSION } from '../server/providers/stripe.js';
import { signatureHeader } from '../server/webhooks.js';
import { FakeStripe, OPENAPI, type Session } from './fake-stripe.js';

/**
 * PS-08 against Stripe, end to end: the page the customer pays on, the money
 * noticed by webhook or by asking, and refunds whose answer gets lost. The
 * stand-in refuses any request field that is not in Stripe's own API document.
 */

const svc = { 'X-Service-Token': 'test-service' };
const WHSEC = 'whsec_from_stripe';
const RETURN = 'https://shop.example.com/order/1?token=t';
let db: Database.Database;
let app: Express;
let clock: number;
let stripe: FakeStripe;

const make = (secretKey: string | null = 'sk_test') =>
  createApp({
    db,
    auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
    webhookSecret: 'master',
    webhookSecrets: { stripe: WHSEC },
    stripeSecretKey: secretKey,
    fetchImpl: stripe.fetch,
    now: () => clock,
  });

beforeEach(() => {
  db = openDb(':memory:');
  clock = Date.parse('2026-07-01T10:00:00Z');
  stripe = new FakeStripe(() => clock);
  app = make();
});

const start = async (fields: Record<string, unknown> = {}) =>
  (await request(app).post('/api/intents').set(svc).send({ reference: 'order:1', description: 'Order 1', amount_minor: 12_345, currency: 'EUR', confirm: true, return_url: RETURN, ...fields })).body;
/** Read from the database: a GET over the API asks Stripe on the way past. */
const status = (id: number) => (db.prepare('SELECT type FROM intent_events WHERE intent_id = ? ORDER BY id').all(id) as { type: string }[]).map((e) => e.type);
const read = async (id: number) => (await request(app).get(`/api/intents/${id}`).set(svc)).body;
const tick = async () => (await request(app).post('/api/tick').set(svc)).body;
const ledger = (id: number) => db.prepare('SELECT direction, amount_minor, reason FROM ledger_entries WHERE intent_id = ? ORDER BY id').all(id);
const session = (): Session => [...stripe.sessions.values()].at(-1)!;

async function event(type: string, object: unknown, at = Math.floor(clock / 1000)): Promise<number> {
  expect(OPENAPI.events, `${type} is not a Stripe event`).toContain(type);
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, object: 'event', type, data: { object } });
  return (
    await request(app).post('/api/webhooks/stripe').set('stripe-signature', signatureHeader(WHSEC, payload, at)).set('content-type', 'application/json').send(payload)
  ).status;
}

async function paid(amount = 10_000) {
  const intent = await start({ amount_minor: amount });
  await event('checkout.session.completed', stripe.pay(session().id));
  return intent.id as number;
}

describe('paying on Stripe’s page', () => {
  it('opens a Checkout Session for exactly the amount asked for', async () => {
    const intent = await start();
    expect(intent).toMatchObject({ status: 'processing', provider: 'stripe', checkout_url: session().url, checkout_expires_at: '2026-07-02T10:00:00.000Z' });
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0]).toEqual({
      method: 'POST',
      path: '/v1/checkout/sessions',
      key: `ps08:${intent.public_id}:confirm:1`,
      params: {
        mode: 'payment',
        success_url: RETURN,
        cancel_url: RETURN,
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': 'eur',
        'line_items[0][price_data][unit_amount]': '12345',
        'line_items[0][price_data][product_data][name]': 'Order 1',
        client_reference_id: intent.public_id,
        'metadata[ref]': intent.public_id,
        'payment_intent_data[metadata][ref]': intent.public_id,
        'payment_intent_data[description]': 'Order 1',
        'adaptive_pricing[enabled]': 'false',
      },
    });
    expect(STRIPE_VERSION).toBe(OPENAPI.version);
  });

  it('books the payment once, however often Stripe says so', async () => {
    const intent = await start();
    const done = stripe.pay(session().id);
    expect(await event('checkout.session.completed', done)).toBe(202);
    // Another delivery has another signature: the replay guard does not see it.
    clock += 1000;
    expect(await event('checkout.session.completed', done)).toBe(202);
    expect(await event('payment_intent.succeeded', { id: done.payment_intent, amount_received: 12_345, currency: 'eur', metadata: { ref: intent.public_id } })).toBe(202);
    expect(ledger(intent.id)).toEqual([{ direction: 'credit', amount_minor: 12_345, reason: 'capture' }]);
    expect(await read(intent.id)).toMatchObject({ status: 'succeeded', checkout_url: null });
  });

  it('notices the payment without any webhook: on the tick, and when somebody looks', async () => {
    const one = await start({ reference: 'a' });
    stripe.pay(session().id);
    await tick();
    expect(status(one.id)).toContain('succeeded');

    const two = await start({ reference: 'b' });
    stripe.pay(session().id);
    clock += 6_000;
    expect((await read(two.id)).status).toBe('succeeded');
  });

  it('a tick never settles a Stripe intent by itself', async () => {
    const intent = await start();
    expect(await tick()).toEqual({ settled: 0, asked: 1 });
    expect((await read(intent.id)).status).toBe('processing');
    expect(ledger(intent.id)).toEqual([]);
  });

  it('waits for a direct debit, and takes in that it bounced', async () => {
    const intent = await start();
    const done = stripe.pay(session().id, 'debit');
    await event('checkout.session.completed', done);
    // Done on the customer's side: nothing left to pay on, nothing paid yet.
    expect(await read(intent.id)).toMatchObject({ status: 'processing', checkout_url: null });
    stripe.sessions.get(done.id)!.payment_intent_status = 'requires_payment_method';
    await tick();
    expect((await read(intent.id)).status).toBe('failed');
    expect(ledger(intent.id)).toEqual([]);

    const other = await start({ reference: 'b' });
    const second = stripe.pay(session().id, 'debit');
    await event('checkout.session.async_payment_succeeded', { ...second, payment_status: 'paid' });
    expect((await read(other.id)).status).toBe('succeeded');
  });

  it('opens a new page when the old one ran out, and ignores the old one afterwards', async () => {
    const intent = await start();
    const old = stripe.expire(session().id);
    await event('checkout.session.expired', old);
    expect(await read(intent.id)).toMatchObject({ status: 'requires_payment', checkout_url: null });
    const again = await request(app).post(`/api/intents/${intent.id}/confirm`).set(svc).send({ return_url: RETURN });
    expect(again.body).toMatchObject({ status: 'processing', checkout_url: session().url });
    expect(session().id).not.toBe(old.id);
    clock += 1000;
    await event('checkout.session.expired', old);
    expect((await read(intent.id)).status).toBe('processing');
  });

  it('does not book a sum other than the one asked for', async () => {
    const intent = await start();
    await event('checkout.session.completed', { ...stripe.pay(session().id), amount_total: 1 });
    expect(status(intent.id)).not.toContain('succeeded');
    expect(ledger(intent.id)).toEqual([]);
  });

  it('refuses to start without a page to come back to, or with one that is no address', async () => {
    const none = await request(app).post('/api/intents').set(svc).send({ reference: 'r', amount_minor: 1, confirm: true });
    expect(none.status).toBe(502);
    expect(none.body.error).toMatch(/return_url/);
    expect((await request(app).post('/api/intents').set(svc).send({ reference: 'r', amount_minor: 1, confirm: true, return_url: 'javascript:alert(1)' })).status).toBe(422);
    expect(stripe.calls).toHaveLength(0);
  });
});

describe('a start that goes wrong', () => {
  it.each([
    ['is refused', { when: 'before', how: 400, message: 'Invalid currency' } as const, /refused: Stripe HTTP 400: Invalid currency/],
    ['is never answered', { when: 'after', how: 'network' } as const, /did not answer/],
    ['meets a broken Stripe', { when: 'before', how: 500 } as const, /did not answer/],
  ])('that %s leaves the intent to be started again', async (_name, next, says) => {
    const { row } = createIntent(db, { reference: 'r', amountMinor: 500, currency: 'EUR', provider: 'stripe', idempotencyKey: null }, clock);
    stripe.next = next;
    const first = await request(app).post(`/api/intents/${row.id}/confirm`).set(svc).send({ return_url: RETURN });
    expect(first.status).toBe(502);
    expect(first.body.error).toMatch(says);
    expect((await read(row.id)).status).toBe('requires_payment');
    const second = await request(app).post(`/api/intents/${row.id}/confirm`).set(svc).send({ return_url: RETURN });
    expect(second.body).toMatchObject({ status: 'processing' });
    // Its own key: Stripe replays a stored 500 for a day under the old one.
    expect(new Set(stripe.calls.map((c) => c.key)).size).toBe(2);
  });

  it('a start that died with the process is given back after a few minutes', async () => {
    const { row } = createIntent(db, { reference: 'r', amountMinor: 500, currency: 'EUR', provider: 'stripe', idempotencyKey: null }, clock);
    db.prepare(`INSERT INTO intent_events (intent_id, type, created_at) VALUES (?, 'processing', ?)`).run(row.id, new Date(clock).toISOString());
    await tick();
    expect((await read(row.id)).status).toBe('processing');
    clock += 6 * 60_000;
    await tick();
    expect((await read(row.id)).status).toBe('requires_payment');
  });

  it('is finished by a replay of the create', async () => {
    stripe.next = { when: 'before', how: 503 };
    const first = await request(app).post('/api/intents').set(svc).send({ reference: 'r', amount_minor: 500, confirm: true, return_url: RETURN, idempotency_key: 'k' });
    expect(first.status).toBe(502);
    const replay = await start({ reference: 'r', amount_minor: 500, idempotency_key: 'k' });
    expect(replay).toMatchObject({ status: 'processing', checkout_url: session().url });
    expect(db.prepare('SELECT COUNT(*) AS n FROM payment_intents').get()).toEqual({ n: 1 });
  });
});

describe('calling a payment off', () => {
  const cancel = (id: number) => request(app).post(`/api/intents/${id}/cancel`).set(svc).send({});

  it('closes the page nobody paid on', async () => {
    const intent = await start();
    expect((await cancel(intent.id)).body).toMatchObject({ status: 'canceled', checkout_url: null });
    expect(session().status).toBe('expired');
    expect((await cancel(intent.id)).status).toBe(200);
  });

  it('is refused when the customer was quicker, and the payment counts', async () => {
    const intent = await start();
    stripe.pay(session().id);
    expect((await cancel(intent.id)).status).toBe(409);
    expect((await read(intent.id)).status).toBe('succeeded');
  });

  it('says so when Stripe cannot be reached, and changes nothing', async () => {
    const intent = await start();
    stripe.next = { when: 'before', how: 'network' };
    expect((await cancel(intent.id)).status).toBe(502);
    expect(status(intent.id)).not.toContain('canceled');
  });
});

describe('refunds', () => {
  const refund = (id: number, body: Record<string, unknown> = {}) => request(app).post(`/api/intents/${id}/refund`).set(svc).send(body);
  const refundCalls = () => stripe.calls.filter((c) => c.method === 'POST' && c.path === '/v1/refunds');

  it('names the payment, the amount and one key', async () => {
    const id = await paid();
    const res = await refund(id, { amount_minor: 4_000 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'partially_refunded', amount_refunded_minor: 4_000, amount_refund_pending_minor: 0 });
    const { public_id } = res.body;
    expect(refundCalls()).toEqual([
      {
        method: 'POST',
        path: '/v1/refunds',
        key: `ps08:${public_id}:refund:1`,
        params: { payment_intent: session().payment_intent, amount: '4000', 'metadata[ref]': public_id, 'metadata[refund]': '1' },
      },
    ]);
  });

  it('keeps a refund whose answer was lost, and finds out what became of it', async () => {
    const id = await paid();
    stripe.next = { when: 'after', how: 'network' };
    const lost = await refund(id, { idempotency_key: 'k' });
    expect(lost.status).toBe(202);
    expect(lost.body).toMatchObject({ status: 'succeeded', amount_refunded_minor: 0, amount_refund_pending_minor: 10_000 });
    // The money may be gone: neither a retry nor a second refund may send it again.
    expect((await refund(id, { idempotency_key: 'k' })).status).toBe(202);
    expect((await refund(id)).status).toBe(409);
    expect(stripe.refunds.size).toBe(1);

    await tick();
    expect(await read(id)).toMatchObject({ status: 'refunded', amount_refund_pending_minor: 0 });
    expect(stripe.refunds.size).toBe(1);
    expect(ledger(id).filter((l) => (l as { direction: string }).direction === 'debit')).toHaveLength(1);
    expect((await refund(id, { idempotency_key: 'k' })).status).toBe(200);
  });

  it('asks again, under the same key, for one that never arrived', async () => {
    const id = await paid();
    stripe.next = { when: 'before', how: 502 };
    expect((await refund(id)).status).toBe(202);
    expect(stripe.refunds.size).toBe(0);
    await tick();
    expect((await read(id)).status).toBe('refunded');
    expect(new Set(refundCalls().map((c) => c.key)).size).toBe(1);
    expect(stripe.refunds.size).toBe(1);
  });

  it('gives the balance back when Stripe clearly refuses', async () => {
    const id = await paid();
    stripe.next = { when: 'before', how: 400, message: 'Charge has already been refunded' };
    const res = await refund(id, { idempotency_key: 'k' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/already been refunded/);
    expect(await read(id)).toMatchObject({ status: 'succeeded', amount_refund_pending_minor: 0 });
    expect((await refund(id, { idempotency_key: 'k' })).body.status).toBe('refunded');
  });

  it('debits only when a pending refund went through', async () => {
    const id = await paid();
    stripe.refundStatus = 'pending';
    expect((await refund(id)).status).toBe(202);
    expect(ledger(id)).toHaveLength(1);
    const kept = [...stripe.refunds.values()][0]!;
    kept.status = 'succeeded';
    await event('refund.updated', kept);
    expect((await read(id)).status).toBe('refunded');
    expect(ledger(id)).toHaveLength(2);
  });

  it('books a refund that came back as money that came back, erasing nothing', async () => {
    const id = await paid();
    await refund(id);
    const kept = Object.assign([...stripe.refunds.values()][0]!, { status: 'failed', failure_reason: 'lost_or_stolen_card' });
    await event('refund.failed', kept);
    clock += 1000;
    await event('refund.failed', kept);
    expect(await read(id)).toMatchObject({ status: 'succeeded', amount_refunded_minor: 0 });
    expect(ledger(id)).toEqual([
      { direction: 'credit', amount_minor: 10_000, reason: 'capture' },
      { direction: 'debit', amount_minor: 10_000, reason: 'refund' },
      { direction: 'credit', amount_minor: 10_000, reason: 'refund returned' },
    ]);
  });

  it('takes in a refund made by hand in the Stripe dashboard, once', async () => {
    const id = await paid();
    const byHand = stripe.addRefund(session().payment_intent!, 2_500);
    await event('refund.created', byHand);
    clock += 1000;
    await event('refund.updated', byHand);
    expect(await read(id)).toMatchObject({ status: 'partially_refunded', amount_refunded_minor: 2_500 });
    expect((await refund(id, { amount_minor: 8_000 })).status).toBe(422);
  });
});

describe('what is not ours to touch', () => {
  it('acknowledges events of other applications on the same Stripe account', async () => {
    expect(await event('checkout.session.completed', { ...stripe.sessions.get('x'), metadata: {}, payment_status: 'paid' })).toBe(202);
    expect(await event('refund.created', { id: 're_x', status: 'succeeded', amount: 5, payment_intent: 'pi_other', metadata: {} })).toBe(202);
    expect(db.prepare('SELECT COUNT(*) AS n FROM refunds').get()).toEqual({ n: 0 });
    expect(readStripeEvent({ type: 'invoice.paid', data: { object: { metadata: { ref: 'pi_x' } } } })).toBeNull();
    expect(readStripeEvent(null)).toBeNull();
  });

  it('keeps pretend money out while real money is configured, and real money off the mock', async () => {
    const mock = await request(app).post('/api/intents').set(svc).send({ reference: 'r', amount_minor: 1, provider: 'mock' });
    expect(mock.status).toBe(422);
    const { row } = createIntent(db, { reference: 'r', amountMinor: 500, currency: 'EUR', provider: 'stripe', idempotencyKey: null }, clock);
    app = make(null); // the key is gone: the intent must not fall to the mock
    expect((await request(app).post(`/api/intents/${row.id}/confirm`).set(svc).send({ return_url: RETURN })).status).toBe(409);
  });

  it('counts as stuck only what Stripe could not be asked about', async () => {
    const count = async () => Number(/payments_processing_intents\{service="ps-08"\} (\d+)/.exec((await request(app).get('/api/metrics')).text)![1]);
    await start();
    expect(await count()).toBe(0);
    clock += 2 * 3_600_000;
    expect(await count()).toBe(1);
    await tick();
    expect(await count()).toBe(0);
  });
});
