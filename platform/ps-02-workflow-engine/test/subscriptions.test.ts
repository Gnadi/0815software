import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createHmac } from 'node:crypto';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import type { FetchLike } from '../server/webhooks.js';
import { serviceCaller } from '../server/callers.js';

/**
 * A service subscribes for itself (MOD-18's event-triggered agents): with
 * its own token granted `subscribe`, a secret it keeps, and only ever its
 * own subscriptions in sight.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [
    serviceCaller('mod-18-ai-agents', 'agents-token', ['subscribe']),
    serviceCaller('mod-99-other', 'other-token', ['subscribe']),
    serviceCaller('ps-07-audit-log', 'audit-token', ['events']),
  ],
};

const SECRET = 'a'.repeat(40);
let app: Express;
let sent: { url: string; body: string; signature: string }[];

beforeEach(() => {
  sent = [];
  const fetchImpl: FetchLike = async (url, init) => {
    sent.push({ url, body: init.body, signature: init.headers['X-Signature']! });
    return { ok: true, status: 200 };
  };
  app = createApp({ db: openDb(':memory:'), auth, now: () => Date.parse('2026-12-08T08:00:00Z'), fetchImpl });
});

const as = (token: string) => ({ 'X-Service-Token': token });
const subscribe = (token: string, body: Record<string, unknown>) => request(app).post('/api/subscriptions').set(as(token)).send(body);

describe('service subscriptions', () => {
  it('deliver an event to the subscriber, signed with the secret it chose', async () => {
    const created = await subscribe('agents-token', { event_type: 'audit.mod-12-support-tickets.ticket.created', url: 'https://agents.example/hooks/ps-02', secret: SECRET });
    expect(created.status).toBe(201);
    expect(created.body.subscription).toMatchObject({ owner: 'mod-18-ai-agents', active: true });
    expect(created.body.subscription.secret).toBeUndefined();

    await request(app).post('/api/events').set(as('audit-token')).send({ type: 'audit.mod-12-support-tickets.ticket.created', payload: { resource: 'ticket:42' } }).expect(200);
    const token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
    await request(app).post('/api/tick').set({ Authorization: `Bearer ${token}` }).expect(200);

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.body)).toEqual({ event_type: 'audit.mod-12-support-tickets.ticket.created', payload: { resource: 'ticket:42' } });
    // In a domain of its own, so the subscriber's check cannot be fed one of its own tokens.
    expect(sent[0]!.signature).toBe(createHmac('sha256', SECRET).update(`subscription.${sent[0]!.body}`).digest('hex'));
  });

  it('show and remove only their own, and take a new secret instead of a duplicate', async () => {
    const mine = (await subscribe('agents-token', { event_type: 'x.y', url: 'https://agents.example/h', secret: SECRET })).body.subscription;
    await subscribe('other-token', { event_type: 'x.y', url: 'https://other.example/h', secret: SECRET });
    const again = await subscribe('agents-token', { event_type: 'x.y', url: 'https://agents.example/h', secret: 'b'.repeat(40) });
    expect(again.status).toBe(200);
    expect(again.body.subscription.id).toBe(mine.id);

    const list = await request(app).get('/api/subscriptions').set(as('agents-token'));
    expect(list.body.subscriptions.map((s: { url: string }) => s.url)).toEqual(['https://agents.example/h']);
    const theirs = (await request(app).get('/api/subscriptions').set(as('other-token'))).body.subscriptions[0];
    expect((await request(app).delete(`/api/subscriptions/${theirs.id}`).set(as('agents-token'))).status).toBe(404);
    expect((await request(app).delete(`/api/subscriptions/${mine.id}`).set(as('agents-token'))).status).toBe(200);
  });

  it('refuse a weak secret, a caller without the scope, and no token', async () => {
    expect((await subscribe('agents-token', { event_type: 'x.y', url: 'https://agents.example/h', secret: 'short' })).status).toBe(422);
    expect((await subscribe('agents-token', { event_type: 'x.y', url: 'not a url', secret: SECRET })).status).toBe(422);
    expect((await subscribe('audit-token', { event_type: 'x.y', url: 'https://agents.example/h', secret: SECRET })).status).toBe(403);
    expect((await request(app).get('/api/subscriptions')).status).toBe(401);
  });
});
