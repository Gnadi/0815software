import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift.
import { BrowserClient } from '../../clients/src/index.js';
import { fakeEngine } from './fake-engine.js';

const PERSON = 'ada@acme.test';
let server: Server;
let client: BrowserClient;
let id: number;

beforeAll(async () => {
  const app = createApp({
    db: openDb(':memory:'),
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('ps-05-connectors', 'gateway-token', ['sessions']), serviceCaller('mod-18-ai-agents', 'agents-token', ['watch'])] },
    engine: fakeEngine({ 'https://shop.example/': { text: 'Shop', password: true } }).engine,
  });
  server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new BrowserClient({ baseUrl: base, serviceToken: 'agents-token' });
  const agent = { 'X-Service-Token': 'gateway-token' };
  id = (await request(app).post('/api/sessions').set(agent).send({ ref: 'run:1', person: PERSON, rule: { rule: 'public', login_sites: ['shop.example'] } })).body.session.id;
  await request(app).post(`/api/sessions/${id}/act`).set(agent).send({ action: 'open', arguments: { url: 'https://shop.example/' } });
});
afterAll(() => server?.close());

describe('BrowserClient against PS-13', () => {
  it('watches, takes over, gives back and stops — for its person only', async () => {
    expect((await client.sessions(PERSON)).sessions).toEqual([expect.objectContaining({ id, ref: 'run:1', state: 'needs_person' })]);
    const view = (await client.view(id, PERSON)).session;
    expect(view.waiting).toMatchObject({ reason: 'login', host: 'shop.example', login_allowed: true });
    expect((await client.frame(id, PERSON)).frame).toBe(Buffer.from('jpeg').toString('base64'));
    expect((await client.takeOver(id, PERSON)).session.state).toBe('taken_over');
    await client.input(id, PERSON, { type: 'text', text: 'x' });
    expect((await client.giveBack(id, PERSON)).session.state).toBe('needs_person');
    await expect(client.view(id, 'max@acme.test')).rejects.toMatchObject({ status: 404 });
    await expect(client.confirm(id, PERSON, true)).rejects.toMatchObject({ status: 409 });
    await client.stop(id, PERSON);
    expect((await client.view(id, PERSON)).session.state).toBe('closed');
  });
});
