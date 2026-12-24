import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { buildPlatform, noopPlatform, type AuditInfo, type PayOrderInfo, type PlatformHooks } from '../server/platform.js';
import type { AuthConfig } from '../server/auth.js';
import { reconcileOrderPayments } from '../server/online-payments.js';
import { moduleSummary } from '../server/summary.js';

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;

function appWith(platform: PlatformHooks): Express {
  return createApp({ db, auth, platform });
}

/** An in-stock seeded product id to buy. */
function someProductId(): number {
  return (db.prepare('SELECT id FROM products WHERE stock > 0 ORDER BY id LIMIT 1').get() as { id: number }).id;
}

/** Add one unit of a product to a fresh guest cart and check out. */
async function checkout(app: Express) {
  const agent = request.agent(app);
  await agent.post('/api/shop/cart/items').send({ product_id: someProductId(), quantity: 1 }).expect(201);
  return agent.post('/api/shop/checkout').send({ name: 'Buyer', email: 'b@example.at', address: 'Teststr. 1', buyer: 'business', company: 'Buyer GmbH' });
}

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
});

/** A stand-in for PS-08: created, then started, then settled whenever a test says so. */
function stubPayments(initial = 'processing', page = false) {
  type Intent = { id: number; public_id: string; status: string; amount_minor: number; checkout_url?: string; key: string };
  const intents = new Map<number, Intent>();
  const calls = { create: [] as PayOrderInfo[], confirm: [] as string[], refund: [] as string[], status: 0 };
  const state = { down: false, refundStatus: 'refunded', loseConfirm: false };
  const copy = ({ key: _key, checkout_url, ...i }: Intent) => ({ ...i, checkout_url: i.status === 'processing' ? (checkout_url ?? null) : null });
  const hooks: PlatformHooks = {
    onlinePayments: true,
    async createPayment(info) {
      if (state.down) throw new Error('PS-08 is down');
      calls.create.push(info);
      const seen = [...intents.values()].find((i) => i.key === info.idempotencyKey);
      if (seen) return copy(seen);
      const id = intents.size + 1;
      intents.set(id, { id, public_id: `pi_${id}`, status: 'requires_payment', amount_minor: info.amountMinor, key: info.idempotencyKey });
      return copy(intents.get(id)!);
    },
    async confirmPayment(id, returnUrl) {
      calls.confirm.push(returnUrl);
      const intent = intents.get(id)!;
      intent.status = initial;
      if (page) intent.checkout_url = `https://pay.example/${id}/${calls.confirm.length}`;
      if (state.loseConfirm) throw new Error('timeout');
      return copy(intent);
    },
    async cancelPayment(id) {
      const intent = intents.get(id)!;
      if (intent.status !== 'processing' || !page) throw new Error('409 already on its way');
      intent.status = 'canceled';
      return copy(intent);
    },
    async refundPayment(id, key) {
      if (state.down) throw new Error('PS-08 is down');
      calls.refund.push(key);
      const intent = intents.get(id)!;
      intent.status = state.refundStatus;
      return copy(intent);
    },
    async audit() {},
    async paymentIntentStatus(id) {
      calls.status += 1;
      if (state.down) throw new Error('PS-08 is down');
      return copy(intents.get(id)!);
    },
  };
  return { hooks, calls, state, intents, settle: (id: number, status: string) => (intents.get(id)!.status = status) };
}

const orderRow = (ref: string) =>
  db.prepare('SELECT id, paid_at, paid_by, payment_ref FROM orders WHERE ref = ?').get(ref) as {
    id: number;
    paid_at: string | null;
    paid_by: string | null;
    payment_ref: string | null;
  };

async function adminCookie(app: Express): Promise<string> {
  const res = await request(app).post('/api/admin/login').send({ username: 'admin', password: 'test-password' });
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

describe('checkout payment via PS-08', () => {
  it('asks for the order total and marks the order paid on success', async () => {
    const ps08 = stubPayments('succeeded');
    const res = await checkout(appWith(ps08.hooks));
    expect(res.status).toBe(201);
    const total = res.body.order.totals.gross_cents;
    expect(ps08.calls.create).toEqual([{ ref: res.body.ref, amountMinor: total, currency: 'EUR', idempotencyKey: `order:${res.body.ref}:${total}:1` }]);
    expect(res.body.payment).toEqual({ status: 'succeeded', public_id: 'pi_1', checkout_url: null });
    expect(res.body.order.payment_status).toBe('paid');
    expect(orderRow(res.body.ref)).toMatchObject({ paid_by: 'customer', payment_ref: 'pi_1' });
  });

  it('sends the customer to the payment page, and back to their own order', async () => {
    const ps08 = stubPayments('processing', true);
    const res = await checkout(createApp({ db, auth, platform: ps08.hooks, publicBaseUrl: 'https://shop.example.at' }));
    expect(res.body.payment.checkout_url).toBe('https://pay.example/1/1');
    expect(ps08.calls.confirm).toEqual([`https://shop.example.at/order/${res.body.ref}?token=${encodeURIComponent(res.body.token)}`]);
  });

  it('has the payment on record before it is started: an answer that got lost is still followed up', async () => {
    const ps08 = stubPayments('processing');
    ps08.state.loseConfirm = true;
    const res = await checkout(appWith(ps08.hooks));
    expect(res.status).toBe(201);
    expect(res.body.payment).toBeNull();
    ps08.settle(1, 'succeeded');
    expect(await reconcileOrderPayments(db, ps08.hooks)).toBe(1);
    expect(orderRow(res.body.ref).payment_ref).toBe('pi_1');
  });

  it('starts no online payment for an order on invoice', async () => {
    const ps08 = stubPayments('processing');
    const agent = request.agent(appWith(ps08.hooks));
    await agent.post('/api/shop/cart/items').send({ product_id: someProductId(), quantity: 1 }).expect(201);
    const res = await agent.post('/api/shop/checkout').send({ name: 'Buyer', email: 'b@example.at', address: 'Teststr. 1', buyer: 'business', company: 'Buyer GmbH', payment: 'invoice' }).expect(201);
    expect(res.body.payment).toBeNull();
    expect(ps08.calls.create).toHaveLength(0);
  });

  it('follows a processing intent up: paid exactly once when a later poll sees it succeed', async () => {
    const ps08 = stubPayments('processing');
    const res = await checkout(appWith(ps08.hooks));
    expect(res.body.payment.status).toBe('processing');
    expect(res.body.order.payment_status).toBe('unpaid');

    expect(await reconcileOrderPayments(db, ps08.hooks)).toBe(0);
    ps08.settle(1, 'succeeded');
    expect(await reconcileOrderPayments(db, ps08.hooks)).toBe(1);
    const again = await Promise.all([reconcileOrderPayments(db, ps08.hooks), reconcileOrderPayments(db, ps08.hooks)]);
    expect(again).toEqual([0, 0]);
    expect(orderRow(res.body.ref)).toMatchObject({ paid_by: 'customer', payment_ref: 'pi_1' });
    // A paid order is not asked about again.
    const asked = ps08.calls.status;
    await reconcileOrderPayments(db, ps08.hooks);
    expect(ps08.calls.status).toBe(asked);
  });

  it('settles lazily when the guest looks the order up', async () => {
    const ps08 = stubPayments('processing');
    const app = appWith(ps08.hooks);
    const res = await checkout(app);
    ps08.settle(1, 'succeeded');
    const lookup = await request(app).get(`/api/shop/orders/${res.body.ref}`).query({ token: res.body.token }).expect(200);
    expect(lookup.body.payment_status).toBe('paid');
    const cookie = await adminCookie(app);
    const id = orderRow(res.body.ref).id;
    const listed = await request(app).get(`/api/admin/orders/${id}/payments`).set('Cookie', cookie).expect(200);
    expect(listed.body.payments).toMatchObject([{ public_id: 'pi_1', status: 'succeeded', booked: true }]);
  });

  it.each(['failed', 'canceled'])('a %s intent marks nothing paid', async (status) => {
    const ps08 = stubPayments('processing');
    const res = await checkout(appWith(ps08.hooks));
    ps08.settle(1, status);
    await reconcileOrderPayments(db, ps08.hooks);
    await reconcileOrderPayments(db, ps08.hooks);
    expect(orderRow(res.body.ref).paid_at).toBeNull();
  });

  it('parks money captured for an order cancelled meanwhile, instead of marking it paid', async () => {
    const ps08 = stubPayments('processing');
    const app = appWith(ps08.hooks);
    const res = await checkout(app);
    const cookie = await adminCookie(app);
    const id = orderRow(res.body.ref).id;
    await request(app).post(`/api/admin/orders/${id}/cancel`).set('Cookie', cookie).expect(200);
    ps08.settle(1, 'succeeded');
    await reconcileOrderPayments(db, ps08.hooks);
    expect(orderRow(res.body.ref).paid_at).toBeNull();
    const listed = await request(app).get(`/api/admin/orders/${id}/payments`).set('Cookie', cookie).expect(200);
    expect(listed.body.payments[0]).toMatchObject({ booked: false, problem: expect.stringContaining('cancelled') });
  });

  it('a PS-08 outage during a poll fails nothing and is asked again later', async () => {
    const ps08 = stubPayments('processing');
    const app = appWith(ps08.hooks);
    const res = await checkout(app);
    ps08.settle(1, 'succeeded');
    ps08.state.down = true;
    await expect(reconcileOrderPayments(db, ps08.hooks)).resolves.toBe(0);
    await request(app).get(`/api/shop/orders/${res.body.ref}`).query({ token: res.body.token }).expect(200);
    ps08.state.down = false;
    expect(await reconcileOrderPayments(db, ps08.hooks)).toBe(1);
  });

  it('is standalone (order placed unpaid, no payment) when Payments is unset', async () => {
    expect(buildPlatform({})).toBe(noopPlatform);
    const res = await checkout(createApp({ db, auth })); // default noop
    expect(res.status).toBe(201);
    expect(res.body.payment).toBeNull();
    expect(res.body.order.payment_status).toBe('unpaid');
    expect(db.prepare('SELECT COUNT(*) AS n FROM order_payments').get()).toEqual({ n: 0 });
  });

  it('a failing payments call never fails the checkout (best-effort)', async () => {
    const app = appWith({
      ...noopPlatform,
      onlinePayments: true,
      async createPayment() {
        throw new Error('payments down');
      },
    });
    const res = await checkout(app);
    expect(res.status).toBe(201); // order still placed
    expect(res.body.order.payment_status).toBe('unpaid');
  });
});

describe('paying later, from the order’s own page', () => {
  const pay = (app: Express, body: { ref: string; token: string }, token = body.token) => request(app).post(`/api/shop/orders/${body.ref}/pay`).send({ token });

  it('hands out the open page again, and a new one after it ran out or the payment failed', async () => {
    const ps08 = stubPayments('processing', true);
    const app = appWith(ps08.hooks);
    const { body } = await checkout(app);
    expect((await pay(app, body)).body.payment.checkout_url).toBe(body.payment.checkout_url);
    ps08.settle(1, 'requires_payment'); // PS-08: the page ran out
    expect((await pay(app, body)).body.payment).toMatchObject({ public_id: 'pi_1', checkout_url: 'https://pay.example/1/2' });
    ps08.settle(1, 'failed');
    expect((await pay(app, body)).body.payment).toMatchObject({ public_id: 'pi_2', checkout_url: 'https://pay.example/2/3' });
    ps08.settle(2, 'succeeded');
    expect((await pay(app, body)).status).toBe(409);
    expect(orderRow(body.ref).payment_ref).toBe('pi_2');
  });

  it('needs the order’s own token, and says so when PS-08 is away', async () => {
    const ps08 = stubPayments('processing', true);
    const app = appWith(ps08.hooks);
    ps08.state.down = true;
    const { body } = await checkout(app);
    expect((await pay(app, body, 'wrong')).status).toBe(404);
    expect((await pay(app, body)).status).toBe(502);
    ps08.state.down = false;
    expect((await pay(app, body)).status).toBe(200);
    expect((await pay(createApp({ db, auth }), body)).status).toBe(409);
  });

  it('closes the open page when the order is cancelled or marked paid by hand', async () => {
    const ps08 = stubPayments('processing', true);
    const app = appWith(ps08.hooks);
    const cookie = await adminCookie(app);
    const one = (await checkout(app)).body;
    await request(app).post(`/api/admin/orders/${orderRow(one.ref).id}/cancel`).set('Cookie', cookie).expect(200);
    const two = (await checkout(app)).body;
    await request(app).post(`/api/admin/orders/${orderRow(two.ref).id}/mark-paid`).set('Cookie', cookie).expect(200);
    expect([...ps08.intents.values()].map((i) => i.status)).toEqual(['canceled', 'canceled']);

    // The customer was quicker: the order is paid, and the cancel is refused.
    const three = (await checkout(app)).body;
    ps08.settle(3, 'succeeded');
    await request(app).post(`/api/admin/orders/${orderRow(three.ref).id}/cancel`).set('Cookie', cookie).expect(409);
    expect(orderRow(three.ref).payment_ref).toBe('pi_3');
  });
});

describe('giving the money back', () => {
  const stockOf = (id: number) => (db.prepare('SELECT stock FROM products WHERE id = ?').get(id) as { stock: number }).stock;
  const today = () => new Date().toISOString().slice(0, 10);

  it('records a refund made outside, with who, when and under which reference — then the order can be cancelled', async () => {
    const app = appWith(noopPlatform);
    const product = someProductId();
    const before = stockOf(product);
    const { ref } = (await checkout(app)).body;
    const id = orderRow(ref).id;
    const cookie = await adminCookie(app);
    const post = (action: string, body: object = {}) => request(app).post(`/api/admin/orders/${id}/${action}`).set('Cookie', cookie).send(body);
    expect((await post('refund', { reference: 'x' })).status).toBe(409); // nothing paid
    await post('mark-paid').expect(200);
    expect((await post('refund')).body.details).toEqual([{ field: 'reference', message: expect.any(String) }]);
    for (const date of ['2020-01-01', '2999-01-01', '2026-02-30', 'soon']) expect((await post('refund', { reference: 'x', date })).status, date).toBe(422);

    const res = await post('refund', { reference: 'Bank 4711', date: today() }).expect(200);
    expect(res.body).toMatchObject({
      payment_status: 'refunded',
      paid_at: null,
      refunds: [{ kind: 'refund', reference: 'Bank 4711', refunded_on: today(), actor: 'admin', paid_by: 'admin', amount_cents: res.body.gross_cents }],
    });
    const listed = async (payment: string) =>
      (await request(app).get(`/api/admin/orders?payment=${payment}&limit=200`).set('Cookie', cookie)).body.orders.some((o: { ref: string }) => o.ref === ref);
    expect([await listed('refunded'), await listed('unpaid'), await listed('paid')]).toEqual([true, false, false]);
    expect((await post('cancel')).body.status).toBe('cancelled');
    expect(stockOf(product)).toBe(before);
  });

  it('takes back a mark that was a mistake: the order is simply unpaid again', async () => {
    const app = appWith(noopPlatform);
    const { ref } = (await checkout(app)).body;
    const id = orderRow(ref).id;
    const cookie = await adminCookie(app);
    const revenue = () => moduleSummary(db).tiles.find((t) => t.key === 'revenue')!.value;
    const before = revenue();
    await request(app).post(`/api/admin/orders/${id}/mark-paid`).set('Cookie', cookie).expect(200);
    expect(revenue()).not.toBe(before);
    const res = await request(app).post(`/api/admin/orders/${id}/refund`).set('Cookie', cookie).send({ kind: 'correction', reference: 'wrong order' }).expect(200);
    expect(res.body.payment_status).toBe('unpaid');
    expect(revenue()).toBe(before);
    await request(app).post(`/api/admin/orders/${id}/mark-paid`).set('Cookie', cookie).expect(200);
  });

  it('sends an online payment back through PS-08, once, under the name of who asked', async () => {
    const ps08 = stubPayments('succeeded');
    const app = appWith(ps08.hooks);
    const { ref } = (await checkout(app)).body;
    const id = orderRow(ref).id;
    const cookie = await adminCookie(app);
    const refund = (body: object = {}) => request(app).post(`/api/admin/orders/${id}/refund`).set('Cookie', cookie).send(body);
    expect((await refund({ kind: 'correction', reference: 'x' })).status).toBe(409);
    ps08.state.down = true;
    expect((await refund()).status).toBe(502);
    expect(orderRow(ref).paid_at).not.toBeNull();
    ps08.state.down = false;

    ps08.state.refundStatus = 'succeeded'; // asked for, not through yet
    expect((await refund()).status).toBe(202);
    expect(orderRow(ref).paid_at).not.toBeNull();
    ps08.settle(1, 'refunded');
    await reconcileOrderPayments(db, ps08.hooks);
    await reconcileOrderPayments(db, ps08.hooks);
    const detail = (await request(app).get(`/api/admin/orders/${id}`).set('Cookie', cookie)).body;
    expect(detail).toMatchObject({ payment_status: 'refunded', refunds: [{ actor: 'admin', reference: 'pi_1', paid_by: 'customer' }] });
    expect(detail.refunds).toHaveLength(1);
    expect(new Set(ps08.calls.refund)).toEqual(new Set(['order-refund:pi_1']));
    // It is not marked paid again because PS-08 still knows the payment.
    expect(orderRow(ref).paid_at).toBeNull();
  });

  it('notices a refund made in the provider’s own dashboard', async () => {
    const ps08 = stubPayments('succeeded');
    const { ref } = (await checkout(appWith(ps08.hooks))).body;
    ps08.settle(1, 'refunded');
    db.prepare(`UPDATE order_payments SET checked_at = '2026-01-01T00:00:00Z'`).run();
    await reconcileOrderPayments(db, ps08.hooks);
    expect(db.prepare('SELECT actor, order_id FROM order_refunds').get()).toEqual({ actor: 'refund in PS-08', order_id: orderRow(ref).id });
  });

  it('can send back money that came in for a cancelled order', async () => {
    const ps08 = stubPayments('processing');
    const app = appWith(ps08.hooks);
    const { ref } = (await checkout(app)).body;
    const id = orderRow(ref).id;
    const cookie = await adminCookie(app);
    await request(app).post(`/api/admin/orders/${id}/cancel`).set('Cookie', cookie).expect(200);
    ps08.settle(1, 'succeeded');
    await reconcileOrderPayments(db, ps08.hooks);
    const res = await request(app).post(`/api/admin/orders/${id}/payments/pi_1/refund`).set('Cookie', cookie).expect(200);
    expect(res.body.payments[0]).toMatchObject({ status: 'refunded', refund_by: 'admin', problem: expect.stringContaining('cancelled') });
    expect((await request(app).post(`/api/admin/orders/${id}/payments/pi_1/refund`).set('Cookie', cookie)).status).toBe(409);
    expect((await request(app).post(`/api/admin/orders/${id}/payments/pi_9/refund`).set('Cookie', cookie)).status).toBe(404);
  });
});

/** PS-08 as it counts refunds: what went back, what is under way, one per key. */
function countingRefunds() {
  const ps08 = stubPayments('succeeded');
  const money = { refunded: 0, pending: 0, holdBack: false, loseAnswer: false, asked: [] as [string, number | undefined][] };
  const seen = new Set<string>();
  const { refundPayment: _full, paymentIntentStatus, ...rest } = ps08.hooks;
  const answer = async (id: number) => {
    const intent = (await paymentIntentStatus(id))!;
    const status = money.refunded === 0 ? 'succeeded' : money.refunded >= intent.amount_minor ? 'refunded' : 'partially_refunded';
    return { ...intent, status, amount_refunded_minor: money.refunded, amount_refund_pending_minor: money.pending };
  };
  const hooks: PlatformHooks = {
    ...rest,
    paymentIntentStatus: answer,
    async refundPayment(id, key, amount) {
      money.asked.push([key, amount]);
      if (!seen.has(key)) {
        seen.add(key);
        const claimed = amount ?? ps08.intents.get(id)!.amount_minor - money.refunded - money.pending;
        if (money.holdBack) money.pending += claimed;
        else money.refunded += claimed;
      }
      if (money.loseAnswer) throw new Error('timeout');
      return answer(id);
    },
  };
  return { hooks, money };
}

describe('giving a part of the money back', () => {
  async function paidOrder(hooks: PlatformHooks) {
    const app = appWith(hooks);
    const { ref } = (await checkout(app)).body;
    const id = orderRow(ref).id;
    const cookie = await adminCookie(app);
    const post = (action: string, body: object = {}) => request(app).post(`/api/admin/orders/${id}/${action}`).set('Cookie', cookie).send(body);
    const detail = async () => (await request(app).get(`/api/admin/orders/${id}`).set('Cookie', cookie)).body;
    return { app, id, ref, post, detail };
  }
  const revenue = () => moduleSummary(db).tiles.find((t) => t.key === 'revenue')!.value;
  const recorded = () => db.prepare('SELECT kind, amount_cents, actor FROM order_refunds ORDER BY id').all();

  it('by hand: the order stays paid, the rest ends it, and it adds up', async () => {
    const { post, detail } = await paidOrder(noopPlatform);
    const nothing = revenue();
    await post('mark-paid').expect(200);
    const { gross_cents: gross } = await detail();
    const first = await post('refund', { reference: 'Bank 1', amount_cents: 100, expected_refunded_cents: 0 }).expect(200);
    expect(first.body).toMatchObject({ payment_status: 'paid', refunded_cents: 100, refunds: [{ kind: 'partial', amount_cents: 100, reference: 'Bank 1' }] });
    // Still ours: not cancellable, and a mistake it was not.
    expect((await post('cancel')).status).toBe(409);
    expect((await post('refund', { kind: 'correction', reference: 'x' })).status).toBe(409);
    expect((await post('refund', { reference: 'x', amount_cents: gross - 99 })).status).toBe(422);
    for (const wrong of [0, -5, 1.5, 'all']) expect((await post('refund', { reference: 'x', amount_cents: wrong })).status, String(wrong)).toBe(422);
    const rest = await post('refund', { reference: 'Bank 2' }).expect(200);
    expect(rest.body).toMatchObject({ payment_status: 'refunded', refunded_cents: 0 });
    expect(recorded()).toEqual([{ kind: 'partial', amount_cents: 100, actor: 'admin' }, { kind: 'refund', amount_cents: gross - 100, actor: 'admin' }]);
    expect(revenue()).toBe(nothing);
    // Paid once more, the count starts anew.
    await post('mark-paid').expect(200);
    expect((await detail()).refunded_cents).toBe(0);
  });

  it('online: through PS-08, twice the same amount is two refunds, and the last one ends it', async () => {
    const { hooks, money } = countingRefunds();
    const { post, detail } = await paidOrder(hooks);
    const { gross_cents: gross } = await detail();
    expect((await post('refund', { amount_cents: 100, expected_refunded_cents: 0 }).expect(200)).body).toMatchObject({ payment_status: 'paid', refunded_cents: 100 });
    await post('refund', { amount_cents: 100, expected_refunded_cents: 100 }).expect(200);
    expect(money.refunded).toBe(200);
    const last = await post('refund', { amount_cents: gross - 200, expected_refunded_cents: 200 }).expect(200);
    expect(last.body.payment_status).toBe('refunded');
    expect(money.refunded).toBe(gross);
    expect(recorded()).toEqual([
      { kind: 'partial', amount_cents: 100, actor: 'admin' },
      { kind: 'partial', amount_cents: 100, actor: 'admin' },
      { kind: 'refund', amount_cents: gross - 200, actor: 'admin' },
    ]);
  });

  it('online: a lost answer does not send the money twice', async () => {
    const { hooks, money } = countingRefunds();
    const { post, detail } = await paidOrder(hooks);
    money.loseAnswer = true;
    expect((await post('refund', { amount_cents: 100, expected_refunded_cents: 0 })).status).toBe(502);
    money.loseAnswer = false;
    // The page still says "nothing given back"; the server knows better by now.
    expect((await post('refund', { amount_cents: 100, expected_refunded_cents: 0 })).status).toBe(409);
    expect(money.refunded).toBe(100);
    expect(await detail()).toMatchObject({ payment_status: 'paid', refunded_cents: 100 });
    expect(recorded()).toEqual([{ kind: 'partial', amount_cents: 100, actor: 'admin' }]);
  });

  it('online: one under way blocks the next, and is recorded when it is through', async () => {
    const { hooks, money } = countingRefunds();
    const { id, post } = await paidOrder(hooks);
    money.holdBack = true;
    const asked = await post('refund', { amount_cents: 100 }).expect(202);
    expect(asked.body.refunded_cents).toBe(0);
    expect((await post('refund', { amount_cents: 50 })).status).toBe(409);
    Object.assign(money, { refunded: 100, pending: 0 });
    await reconcileOrderPayments(db, hooks);
    expect(recorded()).toEqual([{ kind: 'partial', amount_cents: 100, actor: 'admin' }]);
    // Nobody is waiting any more: the next one is not admin's.
    expect(db.prepare('SELECT refund_by, refund_pending_cents FROM order_payments WHERE order_id = ?').get(id)).toEqual({ refund_by: null, refund_pending_cents: 0 });
    const later = async (refunded: number) => {
      money.refunded = refunded;
      db.prepare("UPDATE order_payments SET checked_at = '2026-01-01T00:00:00Z'").run();
      await reconcileOrderPayments(db, hooks);
    };
    await later(130); // in the provider's dashboard
    await later(100); // and the bank sent that one back
    expect(recorded().slice(1)).toEqual([
      { kind: 'partial', amount_cents: 30, actor: 'refund in PS-08' },
      { kind: 'returned', amount_cents: 30, actor: 'refund in PS-08' },
    ]);
  });

  it('online: a refused refund can be asked for again', async () => {
    const { hooks, money } = countingRefunds();
    const { post, detail } = await paidOrder(hooks);
    money.holdBack = true;
    await post('refund', { amount_cents: 100 }).expect(202);
    Object.assign(money, { pending: 0, holdBack: false });
    expect(await detail()).toMatchObject({ payment_status: 'paid', refunded_cents: 0 });
    await post('refund', { amount_cents: 70 }).expect(200);
    expect((await detail()).refunded_cents).toBe(70);
  });

  it('an answer from before a refund does not undo its record', async () => {
    const { hooks, money } = countingRefunds();
    const { post } = await paidOrder(hooks);
    db.prepare("UPDATE order_payments SET checked_at = '2026-01-01T00:00:00Z'").run();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: PlatformHooks = {
      ...hooks,
      async paymentIntentStatus(id) {
        const old = await hooks.paymentIntentStatus(id);
        await gate;
        return old;
      },
    };
    const tick = reconcileOrderPayments(db, slow);
    await new Promise((resolve) => setImmediate(resolve));
    await post('refund', { amount_cents: 100 }).expect(200);
    release();
    await tick;
    expect(money.refunded).toBe(100);
    expect(recorded()).toEqual([{ kind: 'partial', amount_cents: 100, actor: 'admin' }]);
  });
});

describe('every staff write names the person', () => {
  function auditing() {
    const events: AuditInfo[] = [];
    const hooks: PlatformHooks = {
      ...noopPlatform,
      async audit(info) {
        events.push(info);
      },
    };
    return { hooks, events };
  }

  it('stamps the order history with who moved it — the guest for checkout, the admin after', async () => {
    const app = appWith(noopPlatform);
    const res = await checkout(app);
    const cookie = await adminCookie(app);
    const id = orderRow(res.body.ref).id;
    await request(app).post(`/api/admin/orders/${id}/status`).set('Cookie', cookie).send({ status: 'confirmed' }).expect(200);
    const shipped = await request(app).post(`/api/admin/orders/${id}/status`).set('Cookie', cookie).send({ status: 'shipped' }).expect(200);
    expect(shipped.body.events.map((e: { status: string; actor: string }) => [e.status, e.actor])).toEqual([
      ['placed', 'customer'],
      ['confirmed', 'admin'],
      ['shipped', 'admin'],
    ]);
    // The guest's view does not carry staff names.
    const lookup = await request(app).get(`/api/shop/orders/${res.body.ref}`).query({ token: res.body.token }).expect(200);
    expect(lookup.body.events[0]).toEqual({ status: 'placed', at: expect.any(String) });

    const { ref } = (await checkout(app)).body;
    const other = orderRow(ref).id;
    const cancelled = await request(app).post(`/api/admin/orders/${other}/cancel`).set('Cookie', cookie).expect(200);
    expect(cancelled.body.events.at(-1)).toMatchObject({ status: 'cancelled', actor: 'admin' });
  });

  it('records who marked an order paid', async () => {
    const app = appWith(noopPlatform);
    const res = await checkout(app);
    const cookie = await adminCookie(app);
    await request(app).post(`/api/admin/orders/${orderRow(res.body.ref).id}/mark-paid`).set('Cookie', cookie).expect(200);
    expect(orderRow(res.body.ref)).toMatchObject({ paid_by: 'admin', payment_ref: null });
  });

  it('refuses to cancel a paid order before the money went back, and restores no stock', async () => {
    const app = appWith(noopPlatform);
    const res = await checkout(app);
    const cookie = await adminCookie(app);
    const id = orderRow(res.body.ref).id;
    await request(app).post(`/api/admin/orders/${id}/mark-paid`).set('Cookie', cookie).expect(200);
    const stock = () => (db.prepare('SELECT stock FROM products WHERE id = ?').get(someProductId()) as { stock: number }).stock;
    const before = stock();
    const cancel = await request(app).post(`/api/admin/orders/${id}/cancel`).set('Cookie', cookie);
    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toMatch(/paid/);
    expect(stock()).toBe(before);
    expect((await request(app).get(`/api/admin/orders/${id}`).set('Cookie', cookie)).body.status).toBe('placed');
  });

  it('puts product, stock, category and order writes on the audit trail under the admin', async () => {
    const { hooks, events } = auditing();
    const app = appWith(hooks);
    const cookie = await adminCookie(app);
    const category = await request(app).post('/api/admin/categories').set('Cookie', cookie).send({ name: 'Audited' }).expect(201);
    const product = await request(app)
      .post('/api/admin/products')
      .set('Cookie', cookie)
      .send({ sku: 'AUD-1', name: 'Audited', unit_price_cents: 1_000, vat_rate: 20, stock: 3, category_id: category.body.id })
      .expect(201);
    await request(app)
      .put(`/api/admin/products/${product.body.id}`)
      .set('Cookie', cookie)
      .send({ sku: 'AUD-1', name: 'Renamed', unit_price_cents: 1_200, vat_rate: 20, stock: 3, category_id: category.body.id })
      .expect(200);
    await request(app).post(`/api/admin/products/${product.body.id}/stock`).set('Cookie', cookie).send({ delta: -2 }).expect(200);
    await request(app).delete(`/api/admin/products/${product.body.id}`).set('Cookie', cookie).expect(200);
    await request(app).delete(`/api/admin/categories/${category.body.id}`).set('Cookie', cookie).expect(200);
    const order = await checkout(app);
    const id = orderRow(order.body.ref).id;
    await request(app).post(`/api/admin/orders/${id}/status`).set('Cookie', cookie).send({ status: 'confirmed' }).expect(200);
    await request(app).post(`/api/admin/orders/${id}/cancel`).set('Cookie', cookie).expect(200);

    expect(events.map((e) => e.action)).toEqual([
      'category.created',
      'product.created',
      'product.updated',
      'product.stock_adjusted',
      'product.deleted',
      'category.deleted',
      'order.confirmed',
      'order.cancelled',
    ]);
    expect(events.every((e) => e.actor === 'admin')).toBe(true);
    expect(events[3]).toMatchObject({ resource: `product:${product.body.id}`, metadata: { delta: -2, before: 3, after: 1 } });
    expect(events[6]!.resource).toBe(`order:${order.body.ref}`);
    // A refused write records nothing.
    await request(app).post(`/api/admin/orders/${id}/cancel`).set('Cookie', cookie).expect(409);
    expect(events).toHaveLength(8);
  });

  it('is wired only with AUDIT_URL, and an unreachable PS-07 fails no write', async () => {
    expect(buildPlatform({ auditUrl: undefined })).toBe(noopPlatform);
    const hooks = buildPlatform({ auditUrl: 'http://127.0.0.1:9', serviceToken: 't' });
    expect(hooks).not.toBe(noopPlatform);
    await expect(hooks.audit({ actor: 'admin', action: 'x', resource: 'y' })).resolves.toBeUndefined();
    // Payments stay unconfigured: checkout charges nothing.
    expect(hooks.onlinePayments).toBe(false);
    expect(await hooks.createPayment({ ref: 'ORD-1', amountMinor: 100, currency: 'EUR', idempotencyKey: 'k' })).toBeNull();
  });
});
