import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';

const app = createApp({
  db: openDb(':memory:'),
  auth: {
    username: 'admin',
    password: 'p',
    secret: 's',
    ttlHours: 1,
    secureCookie: false,
    callers: [
      serviceCaller('mod-07-storefront', 'shop-token', ['intents']),
      serviceCaller('mod-04-invoice-billing', 'billing-token', ['intents', 'intents:confirm', 'refunds']),
      serviceCaller('other', 'other-token', ['intents', 'intents:confirm', 'refunds']),
    ],
  },
  webhookSecret: 'whsec',
});
const shop = { 'X-Service-Token': 'shop-token' };

describe('a grant for intents alone', () => {
  it('creates and reads intents, but cannot confirm, refund or read the ledger', async () => {
    const created = await request(app).post('/api/intents').set(shop).send({ reference: 'order:1', amount_minor: 1000, currency: 'EUR' });
    expect(created.status).toBe(201);
    const id = created.body.id ?? created.body.intent?.id;
    expect((await request(app).get(`/api/intents/${id}`).set(shop)).status).toBe(200);
    expect((await request(app).post(`/api/intents/${id}/confirm`).set(shop).send({})).status).toBe(403);
    expect((await request(app).post(`/api/intents/${id}/cancel`).set(shop).send({})).status).toBe(403);
    // Nor by the side door: confirming on create is confirming.
    const both = await request(app).post('/api/intents').set(shop).send({ reference: 'order:2', amount_minor: 1000, confirm: true });
    expect(both.status).toBe(403);
    expect((await request(app).get('/api/intents').set(shop)).body.total).toBe(1);
    expect((await request(app).post(`/api/intents/${id}/refund`).set(shop).send({})).status).toBe(403);
    expect((await request(app).get('/api/ledger').set(shop)).status).toBe(403);
  });
});

describe('a grant covers the caller’s own intents', () => {
  const as = (token: string) => ({ 'X-Service-Token': token });
  it('lets no machine start, call off or refund what another one created', async () => {
    const { body } = await request(app).post('/api/intents').set(as('billing-token')).send({ reference: 'invoice:1', amount_minor: 1000, confirm: true });
    for (const action of ['confirm', 'cancel', 'refund']) {
      expect((await request(app).post(`/api/intents/${body.id}/${action}`).set(as('other-token')).send({})).status, action).toBe(403);
    }
    // Its own it may: refused for the state it is in, not for who asks.
    expect((await request(app).post(`/api/intents/${body.id}/refund`).set(as('billing-token')).send({})).status).toBe(422);
  });
});
