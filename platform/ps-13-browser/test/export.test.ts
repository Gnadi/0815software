import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
import { openDb } from '../server/db.js';
import { fakeEngine } from './fake-engine.js';
/** Subject access (GDPR Art. 15): the operator's token gets the answer, a module's does not. */
const db = openDb(':memory:');
const app = createApp({
  db,
  auth: {
    username: 'admin',
    password: 'p',
    secret: 's',
    ttlHours: 1,
    secureCookie: false,
    callers: [serviceCaller('operator', 'operator-token', ['export']), serviceCaller('mod-04-invoice-billing', 'module-token', ['orders'])],
  },
  engine: fakeEngine({}).engine,
});
const AT = '2026-12-01T00:00:00Z';
const ask = (subject: string, token = 'operator-token') => request(app).get('/api/export').query({ subject }).set('X-Service-Token', token);

db.exec(`
  INSERT INTO sessions (id, ref, caller, person, rule, company_data, created_at, closes_at) VALUES (1, 'run:1', 'ps-05', 'ada@acme.test', '{}', 0, '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z'), (2, 'run:2', 'ps-05', 'bob@acme.test', '{}', 0, '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z');
  INSERT INTO session_events (session_id, type, detail, actor, at) VALUES (1, 'opened', NULL, 'agent', '2026-12-01T00:00:00Z'), (2, 'opened', NULL, 'agent', '2026-12-01T00:00:00Z');
`);

describe('subject export', () => {
  it('lists the sessions run for them and what happened in them', async () => {
    const { body } = await ask('ada@acme.test');
    expect(body).toMatchObject({ service: 'ps-13-browser', records: { sessions: [{ id: 1, created_at: AT }], session_events: [{ session_id: 1 }] } });
    expect(body.records.session_events).toHaveLength(1);
  });

  it('answers the operator only, and only for a named subject', async () => {
    expect((await ask('ada@acme.test', 'module-token')).status).toBe(403);
    expect((await ask('ada@acme.test', 'nobody')).status).toBe(401);
    expect((await request(app).get('/api/export?subject=x')).status).toBe(401);
    expect((await ask(' ')).status).toBe(422);
    expect((await ask('%')).body.records).toEqual({});
    expect((await ask('nobody@acme.test')).body.records).toEqual({});
  });
});
