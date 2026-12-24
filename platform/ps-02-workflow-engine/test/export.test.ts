import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
import { openDb } from '../server/db.js';
import { pruneEnded } from '../server/retention.js';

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
});
const AT = '2026-12-01T00:00:00Z';
const ask = (subject: string, token = 'operator-token') => request(app).get('/api/export').query({ subject }).set('X-Service-Token', token);

db.exec(`
  INSERT INTO workflow_instances (id, workflow_key, workflow_version, input, created_at) VALUES (1, 'approval', 1, '{"for":"Ada@acme.test"}', '2026-12-01T00:00:00Z'), (2, 'approval', 1, '{}', '2026-12-01T00:00:00Z');
  INSERT INTO workflow_events (instance_id, type, payload, created_at) VALUES (1, 'created', '{"by":"ada@acme.test"}', '2026-12-01T00:00:00Z'), (2, 'created', '{}', '2026-12-01T00:00:00Z');
`);

describe('subject export', () => {
  it('finds the workflows and payloads that mention them', async () => {
    const { body } = await ask('ada@acme.test');
    expect(body).toMatchObject({ service: 'ps-02-workflow-engine', records: { instances: [{ id: 1, created_at: AT }], instance_events: [{ instance_id: 1 }] } });
  });

  it('RETENTION_DAYS takes what has ended, never what is still running', async () => {
    const own = openDb(':memory:');
    own.exec(`
      INSERT INTO workflow_instances (id, workflow_key, workflow_version, input, created_at) VALUES (1, 'w', 1, '{}', '2020-01-01T00:00:00Z'), (2, 'w', 1, '{}', '2020-01-01T00:00:00Z'), (3, 'w', 1, '{}', '2020-01-01T00:00:00Z');
      INSERT INTO workflow_events (instance_id, type, created_at) VALUES (1, 'created', '2020-01-01T00:00:00Z'), (1, 'completed', '2020-01-02T00:00:00Z'), (2, 'created', '2020-01-01T00:00:00Z'), (3, 'completed', '2026-11-30T00:00:00Z');
      INSERT INTO webhooks (id, event_type, url, secret, created_at) VALUES (1, 'x', 'https://a.example', 's', '2020-01-01T00:00:00Z');
      INSERT INTO webhook_deliveries (webhook_id, event_type, payload, status, next_attempt_at, created_at, updated_at) VALUES
        (1, 'x', '{}', 'delivered', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z'), (1, 'x', '{}', 'pending', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');`);
    const at = Date.parse('2026-12-01T00:00:00Z');
    expect(pruneEnded(own, 0, at)).toBe(0);
    expect(pruneEnded(own, 365, at)).toBe(2);
    expect(own.prepare('SELECT id FROM workflow_instances ORDER BY id').all()).toEqual([{ id: 2 }, { id: 3 }]);
    expect(own.prepare('SELECT status FROM webhook_deliveries').all()).toEqual([{ status: 'pending' }]);
  });

  it('the admin erases one ended instance, not a running one', async () => {
    const { body: login } = await request(app).post('/api/login').send({ username: 'admin', password: 'p' });
    const remove = (id: number) => request(app).delete(`/api/instances/${id}`).set('Authorization', `Bearer ${login.token}`);
    db.exec("INSERT INTO workflow_instances (id, workflow_key, workflow_version, created_at) VALUES (9, 'approval', 1, '2026-12-01T00:00:00Z'); INSERT INTO workflow_events (instance_id, type, created_at) VALUES (9, 'completed', '2026-12-01T00:00:00Z')");
    expect((await request(app).delete('/api/instances/9')).status).toBe(401);
    expect((await remove(2)).status).toBe(409);
    expect((await remove(9)).status).toBe(200);
    expect((await remove(9)).status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM workflow_events WHERE instance_id = 9').get()).toEqual({ n: 0 });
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
