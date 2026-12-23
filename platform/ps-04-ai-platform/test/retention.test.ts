import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { purgeOldContent } from '../server/retention.js';
import { serviceCaller } from '../server/callers.js';
import type { AuthConfig } from '../server/auth.js';
import type { FetchLike } from '../server/providers/index.js';

/** What was said to a model goes after its time, and only where it may (server/retention.ts, models.ts). */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'token', ['*'])],
};
const svc = { 'X-Service-Token': 'token' };
const DAY = 86_400_000;
const SECRET = 'Frau Huber, Ticket 7';
const tool = { name: 'find', description: 'Find', input_schema: { type: 'object', properties: {} } };

let db: Database.Database;
let app: Express;
let clock: number;
let sent: string[];

beforeEach(() => {
  db = openDb(':memory:');
  clock = Date.parse('2026-12-01T08:00:00Z');
  sent = [];
  const fetchImpl: FetchLike = async (url) => {
    sent.push(url);
    return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: 'ok' }], choices: [{ message: { content: 'ok' } }], usage: {} }) };
  };
  app = createApp({ db, auth, now: () => clock, encryptionKey: Buffer.alloc(32, 1), anthropicApiKey: 'k', fetchImpl });
});

async function approve(over: Record<string, unknown> = {}): Promise<number> {
  const a = { Authorization: `Bearer ${(await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string}` };
  const conn = await request(app).post('/api/connections').set(a).send({ kind: 'mock', name: `C${JSON.stringify(over)}` });
  const model = await request(app)
    .post('/api/models')
    .set(a)
    .send({ connection_id: conn.body.connection.id, model: 'mock-chat-001', label: 'Demo', supports_tools: true, input_cents_per_mtok: 100, ...over });
  expect(model.status).toBe(201);
  return model.body.model.id as number;
}

const ask = (b: Record<string, unknown>) => request(app).post('/api/chat/completions').set(svc).send({ messages: [{ role: 'user', content: SECRET }], ...b });
const dump = () => JSON.stringify([db.prepare('SELECT request, response, tool_calls FROM completions').all(), db.prepare('SELECT * FROM embeddings').all(), db.prepare('SELECT * FROM agent_runs').all()]);

describe('retention', () => {
  it('takes the text of calls, transcripts and cached embeddings after the days, and keeps who, what and cost', async () => {
    const model_id = await approve();
    await ask({ model_id, actor: 'ida@acme.test' });
    await ask({});
    await request(app).post('/api/embeddings').set(svc).send({ input: SECRET });
    await request(app).post('/api/agents/run').set(svc).send({ goal: SECRET, max_steps: 1 });
    const before = db.prepare('SELECT id, caller, prompt_tokens, cost_microcents FROM completions').all();
    expect(purgeOldContent(db, 90, clock + 89 * DAY)).toEqual({ completions: 0, agent_runs: 0, embeddings: 0 });
    expect(dump()).toContain('Huber');
    expect(purgeOldContent(db, 90, clock + 91 * DAY)).toEqual({ completions: 3, agent_runs: 1, embeddings: 1 });
    expect(dump()).not.toContain('Huber');
    expect(db.prepare('SELECT id, caller, prompt_tokens, cost_microcents FROM completions').all()).toEqual(before);
    expect(purgeOldContent(db, 90, clock + 92 * DAY)).toEqual({ completions: 0, agent_runs: 0, embeddings: 0 });
  });

  it.each(['by id', 'by provider name'])('a caller that keeps its own record leaves its text for an hour at most (%s)', async (how) => {
    const model_id = how === 'by id' ? await approve() : undefined;
    const call = { model_id, keep_content: false, idempotency_key: 'run-1' };
    const first = await ask(call);
    expect(first.status).toBe(200);
    // A repeat after a dropped connection: the same answer, not a second call.
    expect((await ask(call)).body.id).toBe(first.body.id);
    purgeOldContent(db, 90, clock + 59 * 60_000);
    expect((await ask(call)).body.text).toBe(first.body.text);
    purgeOldContent(db, 90, clock + 61 * 60_000);
    expect(dump()).not.toContain('Huber');
    // Never an empty answer in place of the model's.
    expect((await ask(call)).status).toBe(409);
  });

  it('without a key to repeat, such a text is not written at all', async () => {
    await ask({ model_id: await approve(), keep_content: false, tools: [tool], personal_data: false });
    expect(dump()).not.toContain('Huber');
  });

  it('blanks one call and removes documents on request', async () => {
    const { body } = await ask({});
    expect((await request(app).delete(`/api/completions/${body.id}`).set(svc)).status).toBe(204);
    expect((await request(app).get(`/api/completions/${body.id}`).set(svc)).body.completion).toMatchObject({ response: '', provider: 'mock' });
    expect((await request(app).delete('/api/completions/999').set(svc)).status).toBe(404);

    const add = async (collection: string, text: string) => (await request(app).post('/api/rag/documents').set(svc).send({ collection, text })).body.id as number;
    const one = await add('hr', SECRET);
    await add('faq', SECRET);
    await add('hr', 'Zwei');
    expect((await request(app).delete(`/api/rag/documents/${one}`).set(svc)).status).toBe(204);
    // Another collection still has the text, so its embedding stays.
    expect(dump()).toContain('Huber');
    expect((await request(app).delete('/api/rag/collections/faq').set(svc)).body).toEqual({ deleted: 1 });
    expect(dump()).not.toContain('Huber');
    expect((await request(app).post('/api/rag/search').set(svc).send({ collection: 'hr', query: 'x' })).body.results).toHaveLength(1);
    expect((await request(app).delete('/api/rag/collections/faq').set(svc)).status).toBe(404);
  });
});

describe('personal data', () => {
  it('a call with tools that does not say counts as personal data; saying no is believed', async () => {
    const model_id = await approve({ tier: 'small', personal_data: false });
    expect((await ask({ model_id, tools: [tool] })).status).toBe(409);
    expect((await ask({ tier: 'small', tools: [tool] })).body.details[0].message).toContain('not approved for personal data');
    expect((await ask({ model_id, tools: [tool], personal_data: false })).status).toBe(200);
    expect((await ask({ model_id })).status).toBe(200);
  });

  it('never goes to a vendor named by the former call', async () => {
    const res = await ask({ provider: 'anthropic', personal_data: true });
    expect(res.status).toBe(409);
    expect(sent).toEqual([]);
    expect((await ask({ personal_data: true })).status).toBe(200);
    expect((await ask({ provider: 'anthropic' })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });
});
