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
    callers: [serviceCaller('mod-07-storefront', 'shop-token', ['intents'])],
  },
  webhookSecret: 'whsec',
});
const shop = { 'X-Service-Token': 'shop-token' };

describe('the shop’s grant on PS-08', () => {
  it('creates and reads intents, but cannot confirm, refund or read the ledger', async () => {
    const created = await request(app).post('/api/intents').set(shop).send({ reference: 'order:1', amount_minor: 1000, currency: 'EUR' });
    expect(created.status).toBe(201);
    const id = created.body.id ?? created.body.intent?.id;
    expect((await request(app).get(`/api/intents/${id}`).set(shop)).status).toBe(200);
    expect((await request(app).post(`/api/intents/${id}/confirm`).set(shop).send({})).status).toBe(403);
    expect((await request(app).post(`/api/intents/${id}/refund`).set(shop).send({})).status).toBe(403);
    expect((await request(app).get('/api/ledger').set(shop)).status).toBe(403);
  });
});
