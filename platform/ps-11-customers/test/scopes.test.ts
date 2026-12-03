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
      serviceCaller('mod-04-invoice-billing', 'invoicing-token', ['parties', 'parties:write', 'self']),
      serviceCaller('mod-15-workspace', 'workspace-token', ['parties']),
    ],
  },
});
const as = (token: string) => ({ 'X-Service-Token': token });

describe('per-module service tokens on PS-11', () => {
  it('lets no module rewrite the seller (`self:write` is an operator’s)', async () => {
    const put = await request(app).put('/api/self').set(as('invoicing-token')).send({ name: 'Mallory GmbH', iban: 'DE00' });
    expect(put.status).toBe(403);
    expect((await request(app).get('/api/self').set(as('invoicing-token'))).status).not.toBe(403);
  });

  it('keeps a read-only grant read-only', async () => {
    expect((await request(app).get('/api/parties').set(as('workspace-token'))).status).toBe(200);
    expect((await request(app).post('/api/parties').set(as('workspace-token')).send({ name: 'X' })).status).toBe(403);
    expect((await request(app).post('/api/parties/resolve').set(as('workspace-token')).send({ name: 'X' })).status).toBe(403);
    expect((await request(app).get('/api/export?subject=a@b.c').set(as('invoicing-token'))).status).toBe(403);
  });

  it('answers 401 to a token nobody holds', async () => {
    expect((await request(app).get('/api/parties').set(as('nope'))).status).toBe(401);
  });
});
