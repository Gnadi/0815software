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
      serviceCaller('mod-07-storefront', 'shop-token', ['events']),
      serviceCaller('ticker', 'tick-token', ['tick']),
    ],
  },
});

describe('who filed an audit event', () => {
  it('records the calling module beside the actor it names, and a body cannot forge it', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('X-Service-Token', 'shop-token')
      .send({ actor: 'ada@example.com', action: 'order.paid', resource: 'order:1', metadata: { caller: 'module:mod-04-invoice-billing', n: 1 } });
    expect(res.status).toBe(201);
    expect(res.body.actor).toBe('ada@example.com');
    expect(res.body.metadata).toEqual({ caller: 'module:mod-07-storefront', n: 1 });
  });

  it('refuses a caller without `events` (403) and a token nobody holds (401)', async () => {
    const body = { actor: 'a', action: 'x', resource: 'r' };
    expect((await request(app).post('/api/events').set('X-Service-Token', 'tick-token').send(body)).status).toBe(403);
    expect((await request(app).post('/api/events').set('X-Service-Token', 'nope').send(body)).status).toBe(401);
  });
});
