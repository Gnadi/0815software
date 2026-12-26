import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { COOKIE_NAME } from '../server/auth.js';
import { pinnedClientFetch } from '../server/authorization.js';
import { serviceCaller } from '../server/callers.js';
import { openDb } from '../server/db.js';
import { egressFetch } from '../server/egress.js';
import { seed } from '../server/seed.js';

/** Signing out, changing a password, disabling: what must be over afterwards — and who did it. */

let db: Database.Database;
let app: Express;
let clock: number;
let slept: number[];

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  clock = Date.parse('2026-12-24T08:00:00Z');
  slept = [];
  app = createApp({
    db,
    session: { secret: 'test-secret', ttlHours: 12, secureCookie: false },
    now: () => clock,
    sleep: async (ms) => void slept.push(ms),
    callers: [serviceCaller('mod-03-inventory-management', 'stock-token', ['directory', 'login'])],
  });
});

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = (email: string, password: string, ip?: string) => {
  const req = request(app).post('/api/login');
  if (ip) void req.set('X-Service-Token', 'stock-token').set('X-Client-IP', ip);
  return req.send({ org_slug: 'acme', email, password });
};
const tokenOf = async (email: string, password: string) => (await login(email, password).expect(200)).body.token as string;
const owner = () => tokenOf('owner@acme.test', 'demo-owner');
const member = () => tokenOf('member@acme.test', 'demo-member');
const memberId = () => (db.prepare("SELECT id FROM users WHERE email = 'member@acme.test'").get() as { id: number }).id;
const verdict = async (token: string, by: string) => (await request(app).post('/api/tokens/verify').set(as(by)).send({ token })).body as { valid: boolean; org_slug?: string };

/** An AI app the person connected, as server/authorization.ts keeps it. */
function connectApp(userId: number): () => string | null {
  db.prepare("INSERT INTO oauth_grants (id, org_id, user_id, client_id, client_name, resource, scope, created_at) VALUES ('g1', 1, ?, 'https://app.example/c.json', 'App', 'https://mcp.example', 'mcp:read', '2026-12-01')").run(userId);
  return () => (db.prepare("SELECT revoked_by FROM oauth_grants WHERE id = 'g1'").get() as { revoked_by: string | null }).revoked_by;
}

const signedOutAt = async (): Promise<Record<string, string>> =>
  (await request(app).get('/api/directory/holders?org_slug=acme&permission=org:read').set('X-Service-Token', 'stock-token').expect(200)).body.signed_out;

describe('signing out', () => {
  it('ends the token itself, not only the cookie that held it', async () => {
    const [mine, other, admin] = [await member(), (clock += 1000, await member()), await owner()];
    await request(app).post('/api/logout').set('Cookie', `${COOKIE_NAME}=${encodeURIComponent(mine)}`).expect(200);
    await request(app).get('/api/me').set(as(mine)).expect(401);
    expect((await verdict(mine, admin)).valid).toBe(false);
    // The person's other device stays signed in; that is what "everywhere" is for.
    await request(app).get('/api/me').set(as(other)).expect(200);
    expect(await verdict(other, admin)).toMatchObject({ valid: true, org_slug: 'acme' });
  });

  it('keeps no list longer than the tokens would have lived, nor for ones that are not ours', async () => {
    await request(app).post('/api/logout').set(as('1.1.0.99999999999999.deadbeef')).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM revoked_tokens').get()).toEqual({ n: 0 });
    await request(app).post('/api/logout').set(as(await member())).expect(200);
    clock += 13 * 3_600_000;
    await request(app).post('/api/logout').set(as(await member())).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM revoked_tokens').get()).toEqual({ n: 1 });
  });
});

describe('what ends a person’s access ends all of it', () => {
  it.each([
    ['their own password change', async (mine: string) => request(app).post(`/api/users/${memberId()}/password`).set(as(mine)).send({ current_password: 'demo-member', new_password: 'a-new-long-password' })],
    ['“sign out everywhere”', async (mine: string) => request(app).post('/api/me/sessions/revoke').set(as(mine))],
    ['an administrator ending their sessions', async () => request(app).post(`/api/users/${memberId()}/sessions/revoke`).set(as(await owner()))],
    ['being disabled', async () => request(app).patch(`/api/users/${memberId()}`).set(as(await owner())).send({ status: 'disabled' })],
  ])('%s: sessions, connected AI apps, and a time the modules hold theirs against', async (_what, end) => {
    const mine = await member();
    const revokedBy = connectApp(memberId());
    expect(await signedOutAt()).not.toHaveProperty(['member@acme.test']);
    clock += 5_000;
    expect((await end(mine)).status).toBe(200);
    await request(app).get('/api/me').set(as(mine)).expect(401);
    expect(revokedBy()).toMatch(/@acme\.test$/);
    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(memberId());
    expect((await signedOutAt())['member@acme.test']).toBe(new Date(clock).toISOString());
  });

  it('enabling an account again does not bring back the session it was disabled over', async () => {
    const mine = await member();
    const admin = await owner();
    await request(app).patch(`/api/users/${memberId()}`).set(as(admin)).send({ status: 'disabled' }).expect(200);
    await request(app).patch(`/api/users/${memberId()}`).set(as(admin)).send({ status: 'active' }).expect(200);
    await request(app).get('/api/me').set(as(mine)).expect(401);
  });

  it('never leaves the organization without anyone who can administer it', async () => {
    const admin = await owner();
    const id = (db.prepare("SELECT id FROM users WHERE email = 'owner@acme.test'").get() as { id: number }).id;
    await request(app).patch(`/api/users/${id}`).set(as(admin)).send({ status: 'disabled' }).expect(409);
    await request(app).post(`/api/users/${id}/erase`).set(as(admin)).expect(409);
    // With a second one it is an ordinary change again.
    const role = (db.prepare("SELECT id FROM roles WHERE key = 'owner' AND org_id IS NULL").get() as { id: number }).id;
    await request(app).post(`/api/users/${memberId()}/roles`).set(as(admin)).send({ role_id: role }).expect(200);
    await request(app).patch(`/api/users/${id}`).set(as(admin)).send({ status: 'disabled' }).expect(200);
  });
});

describe('a stranger cannot keep the owner of an account out', () => {
  const HOME = '198.51.100.7';

  it('failures from elsewhere do not slow the place the person signs in from', async () => {
    await login('member@acme.test', 'demo-member', HOME).expect(200);
    for (let i = 0; i < 12; i += 1) await login('member@acme.test', 'nope', `203.0.113.${i}`).expect(401);
    slept = [];
    await login('member@acme.test', 'demo-member', HOME).expect(200);
    expect(slept).toEqual([]);
    // From a new place the account's own count still applies: a delay, not a refusal.
    await login('member@acme.test', 'demo-member', '203.0.113.200').expect(200);
    expect(slept).toHaveLength(1);
  });

  it('a known place is forgotten after 90 days, and its address is not stored', async () => {
    await login('member@acme.test', 'demo-member', HOME).expect(200);
    expect(JSON.stringify(db.prepare('SELECT * FROM login_places').all())).not.toContain(HOME);
    for (let i = 0; i < 6; i += 1) await login('member@acme.test', 'nope', '203.0.113.9').expect(401);
    clock += 91 * 86_400_000;
    for (let i = 0; i < 6; i += 1) await login('member@acme.test', 'nope', '203.0.113.9').expect(401);
    slept = [];
    await login('member@acme.test', 'demo-member', HOME).expect(200);
    expect(slept).toHaveLength(1);
  });

  it('attempts waiting elsewhere do not take the owner’s slot, and only five wait at once', async () => {
    const waiting: (() => void)[] = [];
    app = createApp({
      db,
      session: { secret: 'test-secret', ttlHours: 12, secureCookie: false },
      now: () => clock,
      throttle: { threshold: 0, baseMs: 1, maxMs: 1, windowMs: 60_000 },
      sleep: () => new Promise<void>((resolve) => void waiting.push(resolve)),
      callers: [serviceCaller('mod-03-inventory-management', 'stock-token', ['login'])],
    });
    const held = async (n: number) => {
      while (waiting.length < n) await new Promise((r) => setTimeout(r, 2));
    };
    const first = login('member@acme.test', 'demo-member', HOME).then((r) => r.status);
    await held(1);
    waiting[0]!();
    expect(await first).toBe(200);

    const strangers = Array.from({ length: 5 }, (_, i) => login('member@acme.test', 'nope', `203.0.113.${i}`).then((r) => r.status));
    await held(6);
    await login('member@acme.test', 'nope', '203.0.113.99').expect(429);
    const mine = login('member@acme.test', 'demo-member', HOME).then((r) => r.status);
    await held(7);
    waiting[6]!();
    expect(await mine).toBe(200);
    waiting.forEach((done) => done());
    expect(await Promise.all(strangers)).toEqual([401, 401, 401, 401, 401]);
  });

  it('a stolen session cannot try the password at speed, and does not slow the sign-in either', async () => {
    const mine = await member();
    const change = (current: string) => request(app).post(`/api/users/${memberId()}/password`).set(as(mine)).send({ current_password: current, new_password: 'a-new-long-password' });
    for (let i = 0; i < 8; i += 1) await change(`guess-${i}`).expect(422);
    expect(slept.length).toBeGreaterThan(0);
    slept = [];
    await login('member@acme.test', 'demo-member').expect(200);
    expect(slept).toEqual([]);
  });
});

describe('a page on a sibling subdomain', () => {
  it('cannot write with the administrator’s cookie', async () => {
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(await owner())}`;
    const erase = (headers: Record<string, string>) => request(app).post(`/api/users/${memberId()}/erase`).set('Cookie', cookie).set(headers);
    await erase({ Origin: 'https://shop.firma.test', 'Sec-Fetch-Site': 'same-site' }).expect(401);
    await erase({ 'Sec-Fetch-Site': 'cross-site' }).expect(401);
    expect(db.prepare('SELECT status FROM users WHERE id = ?').get(memberId())).toEqual({ status: 'active' });
    await erase({}).expect(200);
  });
});

describe('the security log', () => {
  const last = (type: string) => {
    const row = db.prepare('SELECT user_id, meta FROM auth_events WHERE type = ? ORDER BY id DESC').get(type) as { user_id: number; meta: string };
    return { user_id: row.user_id, ...(JSON.parse(row.meta) as Record<string, unknown>) };
  };

  it('says who did it, and to whom — a role given or taken included', async () => {
    const admin = await owner();
    const by_user_id = (db.prepare("SELECT id FROM users WHERE email = 'owner@acme.test'").get() as { id: number }).id;
    const user_id = memberId();
    const role = (await request(app).post('/api/roles').set(as(admin)).send({ key: 'clerk', name: 'Clerk', permissions: ['user:read'] }).expect(201)).body.role as { id: number };
    expect(last('role_created')).toMatchObject({ role: 'clerk', permissions: ['user:read'] });
    await request(app).post(`/api/users/${user_id}/roles`).set(as(admin)).send({ role_id: role.id }).expect(200);
    expect(last('role_granted')).toEqual({ user_id, by_user_id, role: 'clerk' });
    await request(app).delete(`/api/users/${user_id}/roles/${role.id}`).set(as(admin)).expect(200);
    expect(last('role_revoked')).toEqual({ user_id, by_user_id, role: 'clerk' });
    await request(app).post(`/api/users/${user_id}/password`).set(as(admin)).send({ new_password: 'a-new-long-password' }).expect(200);
    expect(last('password_changed')).toMatchObject({ user_id, by_user_id });
    await request(app).patch(`/api/users/${user_id}`).set(as(admin)).send({ status: 'disabled' }).expect(200);
    expect(last('user_status_changed')).toEqual({ user_id, by_user_id, from: 'active', to: 'disabled' });
    await request(app).post('/api/users').set(as(admin)).send({ email: 'new@acme.test', name: 'New', password: 'a-new-long-password' }).expect(201);
    expect(last('user_created')).toMatchObject({ by_user_id, roles: ['member'] });
  });

  it('names an API key by its prefix', async () => {
    const minted = await request(app).post('/api/api-keys').set(as(await owner())).send({ name: 'automation' }).expect(201);
    await request(app).patch(`/api/users/${memberId()}`).set(as(minted.body.secret as string)).send({ status: 'disabled' }).expect(200);
    expect(last('user_status_changed')).toMatchObject({ by_api_key: minted.body.api_key.prefix });
  });
});

describe('fetching an AI app’s metadata', () => {
  const answer = async (handler: Parameters<typeof createServer>[1], fetchOut = egressFetch({ mode: 'off', allowHosts: new Set() })) => {
    const server = createServer(handler as never);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client.json`;
    try {
      return await pinnedClientFetch(fetchOut)(url, { headers: {}, redirect: 'error', signal: AbortSignal.timeout(5_000), maxBytes: 5_000 });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  };

  it('reads a plain document', async () => {
    const res = await answer(((_req: unknown, res: { end(s: string): void }) => res.end('{"a":1}')) as never);
    expect(await res.text()).toBe('{"a":1}');
  });

  it('stops at the limit, unpacks nothing, follows nothing, and stays out of our own network', async () => {
    type Res = { writeHead(s: number, h?: Record<string, string>): void; write(b: Buffer): boolean; end(b?: Buffer): void };
    const endless = ((_q: unknown, res: Res) => { for (let i = 0; i < 100; i += 1) res.write(Buffer.alloc(1_000)); res.end(); }) as never;
    await expect(answer(endless)).rejects.toThrow(/larger than 5000/);
    const bomb = gzipSync(Buffer.alloc(2_000_000));
    await expect(answer(((_q: unknown, res: Res) => { res.writeHead(200, { 'Content-Encoding': 'gzip' }); res.end(bomb); }) as never)).rejects.toThrow(/compressed/);
    await expect(answer(((_q: unknown, res: Res) => { res.writeHead(302, { Location: 'http://10.0.0.1/' }); res.end(); }) as never)).rejects.toThrow(/redirects/);
    await expect(answer(((_q: unknown, res: Res) => res.end()) as never, egressFetch({ mode: 'block', allowHosts: new Set() }))).rejects.toThrow(/internal address/);
  });
});
