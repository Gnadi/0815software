import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { AiClient } from '../../clients/src/index.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};

let server: Server;
let baseUrl: string;
let db: Database.Database;

beforeAll(async () => {
  db = openDb(':memory:');
  server = createApp({ db, auth }).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

describe('AiClient ↔ PS-04 contract', () => {
  it('chats, embeds, and round-trips RAG via the deterministic mock', async () => {
    const ai = new AiClient({ baseUrl, serviceToken: 'test-service' });

    const chat = await ai.chat({ messages: [{ role: 'user', content: 'hello' }] });
    expect(typeof chat.text).toBe('string');
    expect(chat.model).toBeDefined();

    const emb = await ai.embed({ input: 'hello world' });
    expect(emb.vectors.length).toBe(1);
    expect(emb.dims).toBeGreaterThan(0);

    const ingested = await ai.ragIngest('kb', 'the sky is blue');
    expect(typeof ingested.id).toBe('number');

    const found = await ai.ragSearch({ collection: 'kb', query: 'sky' });
    expect(found.results.length).toBeGreaterThanOrEqual(1);
    expect(found.results[0]!.text).toContain('sky');

    const agent = await ai.runAgent({ goal: 'summarize the thread' });
    expect(typeof agent.output).toBe('string');

    const read = await ai.extractInvoice({ text: 'Rechnungsnummer R-1\nGesamtbetrag 12,00\nFällig am 30.11.2026', own: { names: ['Kunde AG'] } });
    expect(read).toMatchObject({ source: 'text', syntax: null, embedded: false });
    expect(read.fields).toMatchObject({ invoice_number: 'R-1', gross_cents: 1200, due_date: '2026-11-30' });
    expect(read.document_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('AiClient ↔ PS-04 approved models', () => {
  it('lists approved models and runs a tool call and a structured answer through them', async () => {
    const login = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'test-pass' }),
    });
    const admin = { 'content-type': 'application/json', authorization: `Bearer ${((await login.json()) as { token: string }).token}` };
    const conn = (await (await fetch(`${baseUrl}/api/connections`, { method: 'POST', headers: admin, body: JSON.stringify({ kind: 'mock', name: 'Contract' }) })).json()) as {
      connection: { id: number };
    };
    await fetch(`${baseUrl}/api/models`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ connection_id: conn.connection.id, model: 'mock-chat-001', label: 'Contract', supports_tools: true }),
    });

    const ai = new AiClient({ baseUrl, serviceToken: 'test-service' });
    const { models } = await ai.models();
    const model = models.find((m) => m.label === 'Contract')!;
    expect(model).toMatchObject({ kind: 'mock', supports_tools: true, withdrawn: false });

    const call = await ai.chatWithModel({
      model_id: model.id,
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'find', description: 'Find', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }],
    });
    expect(call).toMatchObject({ stop_reason: 'tool_calls', tool_calls: [{ name: 'find', arguments: { q: 'x' } }] });

    const answer = await ai.chatWithModel({
      model_id: model.id,
      messages: [{ role: 'user', content: 'draft' }],
      response_schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    });
    expect(answer.json).toEqual({ title: 'x' });
  });
});
