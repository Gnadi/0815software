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
  return agent.post('/api/shop/checkout').send({ name: 'Buyer', email: 'b@example.at', address: 'Teststr. 1' });
}

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
});

/** A stand-in for PS-08 whose intents can settle after checkout has answered. */
function stubPayments(initial = 'processing') {
  type Intent = { id: number; public_id: string; status: string; amount_minor: number };
  const intents = new Map<number, Intent>();
  const calls = { pay: [] as PayOrderInfo[], status: 0 };
  const state = { down: false };
  const hooks: PlatformHooks = {
    async payOrder(info) {
      calls.pay.push(info);
      const id = intents.size + 1;
      const intent = { id, public_id: `pi_${id}`, status: initial, amount_minor: info.amountMinor };
      intents.set(id, intent);
      return { ...intent };
    },
    async audit() {},
    async paymentIntentStatus(id) {
      calls.status += 1;
      if (state.down) throw new Error('PS-08 is down');
      return { ...intents.get(id)! };
    },
  };
  return { hooks, calls, state, settle: (id: number, status: string) => (intents.get(id)!.status = status) };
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
  it('passes the order total to payOrder and marks the order paid on success', async () => {
    const ps08 = stubPayments('succeeded');
    const res = await checkout(appWith(ps08.hooks));
    expect(res.status).toBe(201);
    expect(ps08.calls.pay).toHaveLength(1);
    expect(ps08.calls.pay[0]!.ref).toBe(res.body.ref);
    expect(ps08.calls.pay[0]!.amountMinor).toBe(res.body.order.totals.gross_cents);
    expect(res.body.payment).toEqual({ status: 'succeeded', public_id: 'pi_1' });
    expect(res.body.order.payment_status).toBe('paid');
    expect(orderRow(res.body.ref)).toMatchObject({ paid_by: 'customer', payment_ref: 'pi_1' });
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
      async payOrder() {
        throw new Error('payments down');
      },
    });
    const res = await checkout(app);
    expect(res.status).toBe(201); // order still placed
    expect(res.body.order.payment_status).toBe('unpaid');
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

  it('refuses to cancel a paid order — there is no refund path — and restores no stock', async () => {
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
    expect(await hooks.payOrder({ ref: 'ORD-1', amountMinor: 100, currency: 'EUR' })).toBeNull();
  });
});
