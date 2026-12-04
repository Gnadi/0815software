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
      serviceCaller('mod-15-workspace', 'workspace-token', ['people', 'settings']),
      serviceCaller('ticker', 'tick-token', ['tick']),
    ],
  },
  resendApiKey: null,
});
const as = (token: string) => ({ 'X-Service-Token': token });

describe('per-module service tokens on PS-03', () => {
  it('keeps a person’s feed, devices and the stack defaults to the shells', async () => {
    expect((await request(app).get('/api/notifications?recipient=ada@example.com').set(as('shop-token'))).status).toBe(403);
    expect((await request(app).put('/api/notify/settings').set(as('shop-token')).send({})).status).toBe(403);
    expect((await request(app).get('/api/notifications?recipient=ada@example.com').set(as('workspace-token'))).status).toBe(200);
  });

  it('lets an events-only module neither send mail nor report ops', async () => {
    expect((await request(app).post('/api/send').set(as('shop-token')).send({ channel: 'mail', to: 'x@y.z', body: 'B' })).status).toBe(403);
    expect((await request(app).post('/api/ops/events').set(as('shop-token')).send({ kind: 'x', title: 'y' })).status).toBe(403);
  });

  it('lets the ticker tick with its own token, and nothing else', async () => {
    expect((await request(app).post('/api/tick').set(as('tick-token'))).status).toBe(200);
    expect((await request(app).post('/api/tick').set(as('shop-token'))).status).toBe(403);
    expect((await request(app).post('/api/events').set(as('tick-token')).send({})).status).toBe(403);
  });
});
