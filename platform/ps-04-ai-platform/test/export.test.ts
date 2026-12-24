import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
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
});
const AT = '2026-12-01T00:00:00Z';
const ask = (subject: string, token = 'operator-token') => request(app).get('/api/export').query({ subject }).set('X-Service-Token', token);

db.exec(`
  INSERT INTO completions (id, provider, model, request, response, created_at) VALUES (1, 'mock', 'm', '{"messages":"Mail an Ada@acme.test"}', 'ok', '2026-12-01T00:00:00Z'), (2, 'mock', 'm', '{}', 'ok', '2026-12-01T00:00:00Z');
  INSERT INTO rag_documents (id, collection, text, embedding, created_at) VALUES (1, 'c', 'Ansprechpartnerin ada@acme.test', '[]', '2026-12-01T00:00:00Z');
`);

describe('subject export', () => {
  it('finds the questions, answers and knowledge texts that mention them', async () => {
    const { body } = await ask('ada@acme.test');
    expect(body).toMatchObject({ service: 'ps-04-ai-platform', records: { completions: [{ id: 1, created_at: AT }], rag_documents: [{ id: 1 }] } });
    expect(body.records.completions).toHaveLength(1);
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
