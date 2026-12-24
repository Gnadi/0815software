import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
import { loadKey } from '../server/crypto.js';
import { openDb } from '../server/db.js';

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
  encryptionKey: loadKey('33'.repeat(32)),
  webhookSecret: 'wh',
});
const AT = '2026-12-01T00:00:00Z';
const ask = (subject: string, token = 'operator-token') => request(app).get('/api/export').query({ subject }).set('X-Service-Token', token);

db.exec(`
  INSERT INTO gateway_connectors (id, name, kind, prefix, requested_by, created_at, updated_at) VALUES (1, 'Graph', 'm365_graph', 'g', 'bob@acme.test', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  INSERT INTO gateway_accounts (connector_id, person, credentials_encrypted, external_account, connected_at) VALUES (1, 'ada@acme.test', 'SEALED', 'ada@outlook.test', '2026-12-01T00:00:00Z');
  INSERT INTO gateway_calls (connector_id, action, person, ok, duration_ms, bytes, at) VALUES (1, 'mail.read', 'ada@acme.test', 1, 5, 9, '2026-12-01T00:00:00Z'), (1, 'mail.read', 'bob@acme.test', 1, 5, 9, '2026-12-01T00:00:00Z');
`);

describe('subject export', () => {
  it('lists what ran in their name and what they connected, never the credential', async () => {
    const { body } = await ask('ada@acme.test');
    expect(body).toMatchObject({ service: 'ps-05-integration-hub', records: { connected_accounts: [{ external_account: 'ada@outlook.test', connected_at: AT }], calls: [{ action: 'mail.read' }] } });
    expect(body.records.calls).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain('SEALED');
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
