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
      serviceCaller('mod-04-invoice-billing', 'invoicing-token', ['objects:invoices']),
      serviceCaller('mod-12-support-tickets', 'support-token', ['objects:mod-12-attachments']),
    ],
  },
  signingSecret: 'sign',
});
const as = (token: string) => ({ 'X-Service-Token': token });
const content = { content_base64: Buffer.from('hello').toString('base64') };

describe('a module is granted buckets, not the store', () => {
  it('opens the granted bucket and no other', async () => {
    expect((await request(app).post('/api/buckets').set(as('invoicing-token')).send({ name: 'invoices' })).status).toBe(201);
    expect((await request(app).put('/api/objects/invoices/a.pdf').set(as('invoicing-token')).send(content)).status).toBe(201);

    expect((await request(app).post('/api/buckets').set(as('support-token')).send({ name: 'invoices' })).status).toBe(403);
    expect((await request(app).get('/api/objects/invoices/a.pdf').set(as('support-token'))).status).toBe(403);
    expect((await request(app).post('/api/objects/invoices/a.pdf/sign').set(as('support-token')).send({})).status).toBe(403);
    expect((await request(app).get('/api/buckets').set(as('invoicing-token'))).status).toBe(403);
  });

  it('answers 401 to a token nobody holds', async () => {
    expect((await request(app).get('/api/objects/invoices/a.pdf').set(as('nope'))).status).toBe(401);
  });
});
