import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { loginModeOf } from '../server/sso.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { buildPlatform, noopPlatform, type AuditInfo, type PlatformHooks } from '../server/platform.js';
import type { AuthConfig } from '../server/auth.js';

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;
const appWith = (platform: PlatformHooks): Express => createApp({ db, auth, platform });
async function cookie(app: Express): Promise<string> {
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
});

describe('PS-07 audit integration', () => {
  it('records an audit event when a product is created', async () => {
    const events: AuditInfo[] = [];
    const app = appWith({ async audit(info) { events.push(info); } });
    const c = await cookie(app);
    await request(app)
      .post('/api/products')
      .set('Cookie', c)
      .send({ sku: 'TS-9001', name: 'Test Widget', unit: 'pcs', reorder_point: 4 })
      .expect(201);
    await new Promise((r) => setImmediate(r));
    expect(events).toHaveLength(1);
    expect(events[0]!.action).toBe('product.created');
  });

  it('names the person on every product, transfer and purchase-order write', async () => {
    const events: AuditInfo[] = [];
    const app = appWith({ async audit(info) { events.push(info); } });
    const c = await cookie(app);
    const pid = (sku: string) => (db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as { id: number }).id;
    const created = await request(app).post('/api/products').set('Cookie', c).send({ sku: 'TS-9002', name: 'W', unit: 'pcs', reorder_point: 1 }).expect(201);
    await request(app).put(`/api/products/${created.body.id}`).set('Cookie', c).send({ sku: 'TS-9002', name: 'W2', unit: 'pcs', reorder_point: 2 }).expect(200);
    await request(app).delete(`/api/products/${created.body.id}`).set('Cookie', c).expect(200);
    await request(app).post('/api/transfers').set('Cookie', c).send({ product_id: pid('CB-5001'), from_warehouse_id: 1, to_warehouse_id: 3, quantity: 1 }).expect(201);
    const po = await request(app).post('/api/purchase-orders').set('Cookie', c).send({ supplier_id: 1, lines: [{ product_id: pid('AC-4002'), quantity: 2 }] }).expect(201);
    await request(app).post(`/api/purchase-orders/${po.body.id}/order`).set('Cookie', c).expect(200);
    await request(app).post(`/api/purchase-orders/${po.body.id}/receive`).set('Cookie', c).send({ warehouse_id: 1, lines: [{ line_id: po.body.lines[0].id, quantity: 2 }] }).expect(200);
    const draft = await request(app).post('/api/purchase-orders').set('Cookie', c).send({ supplier_id: 1, lines: [{ product_id: pid('AC-4002'), quantity: 1 }] }).expect(201);
    await request(app).delete(`/api/purchase-orders/${draft.body.id}`).set('Cookie', c).expect(200);
    await new Promise((r) => setImmediate(r));
    expect(events.map((e) => e.action)).toEqual([
      'product.created', 'product.updated', 'product.deleted', 'stock.transfer',
      'purchase_order.created', 'purchase_order.ordered', 'purchase_order.received',
      'purchase_order.created', 'purchase_order.deleted',
    ]);
    expect(new Set(events.map((e) => e.actor))).toEqual(new Set(['admin']));
  });

  it('is a no-op when AUDIT_URL is unset (standalone)', async () => {
    expect(buildPlatform({})).toBe(noopPlatform);
    const app = createApp({ db, auth });
    const c = await cookie(app);
    await request(app).post('/api/products').set('Cookie', c).send({ sku: 'TS-1', name: 'W', unit: 'pcs', reorder_point: 1 }).expect(201);
  });
});


describe('SSO login-exchange', () => {
  it('tells the login form which credentials this deployment accepts', async () => {
    // Public on purpose: the form reads it before anyone is signed in.
    await request(createApp({ db, auth }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: false, defaultCredentials: false });
    await request(createApp({ db, auth, loginMode: { sso: true, org: 'acme' } }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: true, org: 'acme', defaultCredentials: false });
  });

  it('reads the login mode off the same config the verifier switches on', () => {
    expect(loginModeOf({})).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001' })).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001', identityOrg: 'acme' })).toEqual({
      sso: true,
      org: 'acme',
    });
  });

  it('lets PS-01 decide the login, bypassing local credentials', async () => {
    // The injected verifier stands in for a configured PS-01: it approves
    // despite a wrong local password, so the module must still issue a session.
    const app = createApp({ db, auth, verifyLogin: async () => ({ ok: true, actor: 'ada@acme.test', access: 'manage', recoveryCodes: null, identityToken: 'ps01-session', permissions: [] }) });
    await request(app).post('/api/login').send({ username: 'admin', password: 'wrong-password' }).expect(200);
  });

  it('rejects when PS-01 rejects, even with correct local credentials', async () => {
    const app = createApp({ db, auth, verifyLogin: async () => ({ ok: false, reason: 'rejected' }) });
    await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(401);
  });

  it('falls back to local credentials when SSO is unconfigured (null)', async () => {
    const app = createApp({ db, auth, verifyLogin: async () => null });
    await request(app).post('/api/login').send({ username: 'admin', password: 'nope' }).expect(401);
    await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(200);
  });
});
