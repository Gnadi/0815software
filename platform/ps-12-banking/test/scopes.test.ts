import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { Transport } from '../server/transport.js';
import { serviceCaller } from '../server/callers.js';

/**
 * Each module holds its own token, granted only what it calls. The shop may
 * take payments elsewhere; it must not be able to move money from here.
 */
const app = createApp({
  db: openDb(':memory:'),
  auth: {
    username: 'admin',
    password: 'p',
    secret: 's',
    ttlHours: 1,
    secureCookie: false,
    callers: [
      serviceCaller('mod-04-invoice-billing', 'invoicing-token', ['orders', 'statements']),
      serviceCaller('mod-07-storefront', 'shop-token', ['intents']),
    ],
  },
  keySecret: '55'.repeat(32),
  transport: new Transport({ post: async () => ({ status: 200, body: '' }) }),
});
const as = (token: string) => ({ 'X-Service-Token': token });

describe('per-module service tokens on PS-12', () => {
  it('refuses another module’s token on payment orders with 403', async () => {
    expect((await request(app).post('/api/orders').set(as('shop-token')).send({})).status).toBe(403);
    expect((await request(app).get('/api/orders').set(as('shop-token'))).status).toBe(403);
    expect((await request(app).get('/api/entries').set(as('shop-token'))).status).toBe(403);
  });

  it('refuses a token nobody holds with 401', async () => {
    expect((await request(app).get('/api/orders').set(as('dev-service-token'))).status).toBe(401);
  });

  it('admits the module granted `orders`, and only to what it was granted', async () => {
    expect((await request(app).get('/api/orders').set(as('invoicing-token'))).status).toBe(200);
    expect((await request(app).get('/api/entries').set(as('invoicing-token'))).status).toBe(200);
    expect((await request(app).get('/api/banks').set(as('invoicing-token'))).status).toBe(403);
    // An operator route stays an operator's, whatever the module was granted.
    expect((await request(app).get('/api/connections').set(as('invoicing-token'))).status).toBe(403);
  });
});
