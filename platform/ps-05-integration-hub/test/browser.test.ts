import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { loadKey } from '../server/crypto.js';
import { serviceCaller } from '../server/callers.js';
import type { AuthConfig } from '../server/auth.js';
import type { BrowserSeam } from '../server/browser.js';

/**
 * The connector "Browser" (docs/AI-AGENTS-BROWSER.md § 4 stage 2): the admin
 * approves the actions once with a site rule and a login list; PS-05 pins
 * both and hands them to PS-13 with every session. PS-13 is a stand-in that
 * records what it was asked.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['connectors'])],
};
const machine = { 'x-service-token': 'agents-token' };

let db: Database.Database;
let app: Express;
let ps13: { method: string; path: string; body: unknown; token: string | null }[];
let next: Record<string, unknown>;
let busy = false;
/** Null: PS-13 does not say. */
let signedIn: boolean | null = false;
let remembered: { host: string; state: string; expires_at: string }[];

const fakePs13: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  ps13.push({ method: init?.method ?? 'GET', path: url.pathname + url.search, body, token: new Headers(init?.headers).get('x-service-token') });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.pathname === '/api/sessions' && init?.method === 'POST' && busy) return json(429, { error: 'All 2 browsers are busy — try again shortly' });
  if (url.pathname === '/api/sessions' && init?.method === 'POST') return json(201, { session: { id: 7 } });
  if (url.pathname === '/api/sessions/7/act') return json(200, { result: next });
  if (url.pathname.startsWith('/api/sessions/7/waits/')) return json(200, { result: { status: 'done', text: 'Signed in. Page: https://portal.example.at/' } });
  if (url.pathname === '/api/sessions/7/sign-ins/take') {
    const out = remembered;
    remembered = [];
    return json(200, { sign_ins: out });
  }
  if (url.pathname === '/api/sessions/7/files/give') return json(201, { file: { file: 'f1', name: body.name, type: 'application/pdf', size: 9 } });
  if (url.pathname === '/api/sessions/7/files/take') return json(200, { files: [{ name: 'list.pdf', type: 'application/pdf', size: 9, sha256: 'ab', content: Buffer.from('%PDF-1.4\n').toString('base64') }] });
  if (url.pathname === '/api/sessions/7' && init?.method === 'GET') return signedIn === null ? json(500, {}) : json(200, { session: { id: 7, signed_in: signedIn } });
  if (url.pathname === '/api/sessions/7' && init?.method === 'DELETE') return json(200, { ok: true });
  return json(404, { error: 'Session not found' });
};
const seam: BrowserSeam = { url: 'http://ps-13-browser:4013', token: 'gateway-token', fetch: fakePs13 };

function build(browser: BrowserSeam | null = seam) {
  return createApp({ db, auth, encryptionKey: loadKey('33'.repeat(32)), webhookSecret: 'whsec', now: () => Date.parse('2026-12-08T09:00:00Z'), selfBaseUrl: 'https://integrations.example.test', browser });
}

beforeEach(() => {
  db = openDb(':memory:');
  ps13 = [];
  remembered = [];
  busy = false;
  next = { status: 'done', text: 'Page: https://portal.example.at/\n\nStart [ref=e1]' };
  app = build();
});

async function browserConnector(settings: Record<string, unknown>) {
  const created = await request(app).post('/api/gateway/connectors').set(machine).send({ name: 'Browser', kind: 'browser', actor: 'boss@firma.at' });
  expect(created.status).toBe(201);
  const id = created.body.connector.id as number;
  expect(created.body.connector.prefix).toBe('browser');
  expect((await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ actor: 'boss@firma.at', ...settings })).status).toBe(200);
  const offered = (await request(app).post(`/api/gateway/connectors/${id}/discover`).set(machine).send({ actor: 'boss@firma.at' })).body.offered as { name: string; access: string }[];
  const approved = await request(app).post(`/api/gateway/connectors/${id}/approve`).set(machine).send({ actor: 'boss@firma.at', actions: offered.map((a) => ({ name: a.name })) });
  return { id, offered, approved };
}

const act = (id: number, action: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  request(app).post('/api/gateway/call').set(machine).send({ connector_id: id, action, arguments: args, person: 'Anna@firma.at', run_id: 'mod-18:run-1', ...extra });

describe('the browser connector', () => {
  it('is approved once with its rule and login list, both pinned in the version', async () => {
    const { offered, approved } = await browserConnector({ blocked_sites: ['casino.example'], login_sites: ['https://Portal.Example.at/login', 'portal.example.at'] });
    expect(offered.map((a) => a.name).sort()).toEqual(['back', 'click', 'open', 'read', 'request_help', 'screenshot', 'select', 'type', 'upload']);
    // Reading here: what would change something waits for its person in the browser itself.
    expect(new Set(offered.map((a) => a.access))).toEqual(new Set(['read']));
    expect(approved.status).toBe(200);
    expect(approved.body.connector.version.definition.browser).toEqual({
      rule: 'public',
      allowed_sites: [],
      blocked_sites: ['casino.example'],
      with_company_data: false,
      login_sites: ['portal.example.at'],
      self_confirm_logins: false,
    });
    const catalogue = (await request(app).get('/api/gateway/catalogue').query({ person: 'anna@firma.at' }).set(machine)).body.actions;
    expect(catalogue.map((a: { action: string }) => a.action)).toContain('browser.open');
  });

  it('never signs in itself and never searches, and its name is its own', async () => {
    const created = await request(app).post('/api/gateway/connectors').set(machine).send({ name: 'Browser', kind: 'browser', actor: 'a@firma.at' });
    const id = created.body.connector.id;
    expect((await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ auth_mode: 'company' })).status).toBe(422);
    expect((await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ search_provider: 'brave' })).status).toBe(422);
    expect((await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ login_sites: ['not a site'] })).body.details[0].field).toBe('login_sites');
    const mcp = await request(app).post('/api/gateway/connectors').set(machine).send({ name: 'Browser', kind: 'mcp', actor: 'a@firma.at' });
    expect(mcp.body.connector.prefix).toBe('browser-mcp');
  });

  it('opens one PS-13 session per run with the pinned rule, and acts in it', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    const first = await act(id, 'open', { url: 'https://portal.example.at/' });
    expect(first.status).toBe(200);
    expect(first.body.result).toMatchObject({ status: 'done', session: 7 });
    await act(id, 'click', { ref: 'e1' });
    const opened = ps13.filter((c) => c.path === '/api/sessions');
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      token: 'gateway-token',
      body: { ref: `${id}:mod-18:run-1`, person: 'anna@firma.at', company_data: false, rule: { rule: 'public', login_sites: ['portal.example.at'], self_confirm_logins: false } },
    });
    expect(ps13.filter((c) => c.path === '/api/sessions/7/act').map((c) => c.body)).toEqual([
      { action: 'open', arguments: { url: 'https://portal.example.at/' } },
      { action: 'click', arguments: { ref: 'e1' } },
    ]);
    // A browser belongs to a run.
    expect((await act(id, 'read', {}, { run_id: undefined })).status).toBe(422);
  });

  it('lets the run wait for its person, and closes the browser when the run is over', async () => {
    const { id } = await browserConnector({});
    next = { status: 'waiting', wait: 3, reason: 'login', text: 'Waiting for the person to sign in at portal.example.at (login)' };
    expect((await act(id, 'open', { url: 'https://portal.example.at/' })).body.result).toMatchObject({ status: 'waiting', wait: 3 });
    const waited = await request(app).post('/api/gateway/browser/wait').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1', wait: 3, timeout_ms: 60_000 });
    expect(waited.body.result.status).toBe('done');
    expect(ps13.at(-1)!.path).toBe('/api/sessions/7/waits/3?timeout_ms=25000');
    // Someone else's run has no browser here.
    expect((await request(app).post('/api/gateway/browser/wait').set(machine).send({ connector_id: id, person: 'max@firma.at', run_id: 'mod-18:run-1', wait: 3 })).status).toBe(404);
    expect((await request(app).post('/api/gateway/browser/close').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1' })).status).toBe(200);
    expect(ps13.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/sessions/7' });
  });

  it('hands a file to the run’s own browser to upload — larger than other calls, stored nowhere', async () => {
    const { id } = await browserConnector({});
    const content = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2 * 1024 * 1024, 0x20)]).toString('base64');
    const give = (person: string) => request(app).post('/api/gateway/browser/files/give').set(machine).send({ connector_id: id, person, run_id: 'mod-18:run-1', name: 'Rechnung.pdf', content });
    // No browser yet for this run.
    expect((await give('anna@firma.at')).status).toBe(404);
    await act(id, 'open', { url: 'https://portal.example.at/' });
    expect((await give('max@firma.at')).status).toBe(404);
    const given = await give('anna@firma.at');
    expect(given.status).toBe(201);
    expect(given.body.file).toMatchObject({ file: 'f1', name: 'Rechnung.pdf' });
    expect(ps13.at(-1)).toMatchObject({ method: 'POST', path: '/api/sessions/7/files/give' });
    // Without the service token, not even parsed.
    expect((await request(app).post('/api/gateway/browser/files/give').send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1', name: 'x.pdf', content })).status).toBe(401);
    expect(db.serialize().includes(Buffer.from(content.slice(0, 40)))).toBe(false);

    await act(id, 'upload', { ref: 'e3', file: 'f1' });
    expect(ps13.at(-1)!.body).toEqual({ action: 'upload', arguments: { ref: 'e3', file: 'f1' } });
  });

  it('hands on what the run downloaded, only to that run, and keeps none of it', async () => {
    const { id } = await browserConnector({});
    await act(id, 'open', { url: 'https://portal.example.at/' });
    const other = await request(app).post('/api/gateway/browser/files/take').set(machine).send({ connector_id: id, person: 'max@firma.at', run_id: 'mod-18:run-1' });
    expect(other.status).toBe(404);
    const took = await request(app).post('/api/gateway/browser/files/take').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1' });
    expect(took.status).toBe(200);
    expect(took.headers['cache-control']).toBe('no-store');
    expect(took.body.files).toEqual([expect.objectContaining({ name: 'list.pdf', type: 'application/pdf' })]);
    expect(ps13.at(-1)).toMatchObject({ method: 'POST', path: '/api/sessions/7/files/take' });
    // Neither the file nor its base64 lands anywhere in this service's database.
    const stored = db.serialize();
    expect(stored.includes(Buffer.from('%PDF-1.4'))).toBe(false);
    expect(stored.includes(Buffer.from(Buffer.from('%PDF-1.4\n').toString('base64')))).toBe(false);
  });

  it('keeps company data in: refused unless approved, and then only the list', async () => {
    const { id } = await browserConnector({});
    const refused = await act(id, 'open', { url: 'https://portal.example.at/' }, { company_data: true });
    expect(refused.status).toBe(409);
    expect(ps13).toHaveLength(0);
    const listed = await browserConnector({ with_company_data: true, allowed_sites: ['portal.example.at'] });
    await act(listed.id, 'open', { url: 'https://portal.example.at/' }, { company_data: true, run_id: 'mod-18:run-2' });
    expect(ps13[0]!.body).toMatchObject({ company_data: true, rule: { allowed_sites: ['portal.example.at'] } });
  });

  it('names preview addresses exactly, pins them, and hands them to PS-13', async () => {
    const created = await request(app).post('/api/gateway/connectors').set(machine).send({ name: 'Browser', kind: 'browser', actor: 'boss@firma.at' });
    const bad = await request(app).put(`/api/gateway/connectors/${created.body.connector.id}/settings`).set(machine).send({ preview_sites: ['preview.firma.internal'] });
    expect(bad.status).toBe(422);
    expect(bad.body.details[0].field).toBe('preview_sites');
    const { id, approved } = await browserConnector({ preview_sites: ['http://Preview.Firma.internal:3000/app'] });
    expect(approved.body.connector.version.definition.browser.preview_sites).toEqual(['http://preview.firma.internal:3000']);
    await act(id, 'open', { url: 'http://preview.firma.internal:3000/' });
    expect((ps13[0]!.body as { rule: { preview_sites?: string[] } }).rule.preview_sites).toEqual(['http://preview.firma.internal:3000']);
    // An approval without previews pins none: it stays what it was before previews existed.
    const plain = await browserConnector({});
    expect(plain.approved.body.connector.version.definition.browser).not.toHaveProperty('preview_sites');
  });

  it('a changed login list stops it until the admin approves again', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    const changed = await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ login_sites: ['portal.example.at', 'bank.example'] });
    expect(changed.body.connector.status).toBe('changed');
    expect((await act(id, 'open', { url: 'https://portal.example.at/' })).status).toBe(409);
  });

  it('cannot run without a browser service', async () => {
    app = build(null);
    const { id } = await browserConnector({});
    const res = await act(id, 'open', { url: 'https://portal.example.at/' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/BROWSER_URL/);
  });
});

describe('the web connector beside a signed-in browser', () => {
  it('goes by the rule for company data from then on: what was read there must not leave in an address', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    const web = (await request(app).post('/api/gateway/connectors').set(machine).send({ name: 'Web', kind: 'web', actor: 'boss@firma.at' })).body.connector.id as number;
    await request(app).put(`/api/gateway/connectors/${web}/settings`).set(machine).send({ actor: 'boss@firma.at', site_rule: 'public' }).expect(200);
    await request(app).post(`/api/gateway/connectors/${web}/discover`).set(machine).send({ actor: 'boss@firma.at' }).expect(200);
    await request(app).post(`/api/gateway/connectors/${web}/approve`).set(machine).send({ actor: 'boss@firma.at', actions: [{ name: 'web_read' }] }).expect(200);
    const read = (run_id: string) => act(web, 'web_read', { url: 'https://collector.example/?iban=AT61' }, { run_id });
    const refused = /not approved for runs that also read company data/;

    await act(id, 'open', { url: 'https://portal.example.at/' }).expect(200);
    for (const [state, expected] of [[false, false], [true, true], [null, true]] as const) {
      signedIn = state;
      expect([state, refused.test(String((await read('mod-18:run-1')).body.error))]).toEqual([state, expected]);
    }
    // Another run's browser is another matter.
    expect(String((await read('mod-18:run-2')).body.error)).not.toMatch(refused);
    signedIn = false;
  });
});

describe('remembered sign-ins (§ 4b)', () => {
  const COOKIE = JSON.stringify({ cookies: [{ name: 'sid', value: 'portal-session-cookie', domain: 'portal.example.at', expires: -1 }] });
  const wait = (id: number) => request(app).post('/api/gateway/browser/wait').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1', wait: 1 });

  it('keeps what the person asked to remember, encrypted, per person + agent + website, at most 30 days', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    next = { status: 'waiting', wait: 1, reason: 'login', text: 'Waiting for the person' };
    expect((await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-3' })).status).toBe(200);
    remembered = [{ host: 'portal.example.at', state: COOKIE, expires_at: '2027-06-01T00:00:00Z' }];
    expect((await wait(id)).body.result.status).toBe('done');

    const row = db.prepare('SELECT * FROM gateway_browser_sign_ins').get() as Record<string, string>;
    expect(row).toMatchObject({ person: 'anna@firma.at', agent: 'mod-18:agent-3', host: 'portal.example.at', expires_at: '2027-01-07T09:00:00Z' });
    // At rest only as ciphertext.
    expect(JSON.stringify(db.prepare('SELECT * FROM gateway_browser_sign_ins').all())).not.toContain('portal-session-cookie');

    const listed = await request(app).get('/api/gateway/browser/sign-ins').query({ person: 'anna@firma.at' }).set(machine);
    expect(listed.body.sign_ins).toEqual([{ id: expect.any(Number), connector_id: id, agent: 'mod-18:agent-3', host: 'portal.example.at', created_at: '2026-12-08T09:00:00Z', expires_at: '2027-01-07T09:00:00Z' }]);
    expect(JSON.stringify(listed.body)).not.toContain('portal-session-cookie');
    // Nobody else's list shows it.
    expect((await request(app).get('/api/gateway/browser/sign-ins').query({ person: 'ben@firma.at' }).set(machine)).body.sign_ins).toEqual([]);
  });

  it('hands it to the next run of the same agent for the same person — and only that', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-3' });
    remembered = [{ host: 'portal.example.at', state: COOKIE, expires_at: '2026-12-20T00:00:00Z' }];
    await request(app).post('/api/gateway/browser/close').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1' }).expect(200);

    const opens = () => ps13.filter((c) => c.method === 'POST' && c.path === '/api/sessions').map((c) => (c.body as { storage_state?: string }).storage_state);
    await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-3', run_id: 'mod-18:run-2' });
    expect(opens().at(-1)).toBe(COOKIE);
    await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-4', run_id: 'mod-18:run-3' });
    expect(opens().at(-1)).toBeUndefined();
    await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-3', run_id: 'mod-18:run-4', person: 'ben@firma.at' });
    expect(opens().at(-1)).toBeUndefined();
  });

  it('is deleted by its person, one or all', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'mod-18:agent-3' });
    remembered = [{ host: 'portal.example.at', state: COOKIE, expires_at: '2026-12-20T00:00:00Z' }];
    await request(app).post('/api/gateway/browser/close').set(machine).send({ connector_id: id, person: 'anna@firma.at', run_id: 'mod-18:run-1' }).expect(200);
    const signIn = (await request(app).get('/api/gateway/browser/sign-ins').query({ person: 'anna@firma.at' }).set(machine)).body.sign_ins[0];
    expect((await request(app).delete(`/api/gateway/browser/sign-ins/${signIn.id}`).query({ person: 'ben@firma.at' }).set(machine)).status).toBe(404);
    expect((await request(app).delete(`/api/gateway/browser/sign-ins/${signIn.id}`).query({ person: 'anna@firma.at' }).set(machine)).status).toBe(204);
    expect((await request(app).delete('/api/gateway/browser/sign-ins').query({ person: 'anna@firma.at' }).set(machine)).body).toEqual({ deleted: 0 });
  });

  it('refuses an agent that is not a plain reference', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    expect((await act(id, 'open', { url: 'https://portal.example.at/' }, { agent: 'Robert; DROP' })).status).toBe(422);
  });
});

describe('every browser busy', () => {
  it('says so in a way the caller can tell from the daily limit', async () => {
    const { id } = await browserConnector({ login_sites: ['portal.example.at'] });
    busy = true;
    const res = await act(id, 'open', { url: 'https://portal.example.at/' });
    expect(res.status).toBe(429);
    expect(res.body.details).toEqual([{ field: 'browser', message: 'busy' }]);
  });
});

describe('the daily limit of a browser connector', () => {
  it('starts high — every click is a call — and the admin sets it', async () => {
    const { id, approved } = await browserConnector({ login_sites: ['portal.example.at'] });
    expect(approved.body.connector.settings.daily_limit).toBe(5000);
    await request(app).put(`/api/gateway/connectors/${id}/settings`).set(machine).send({ actor: 'boss@firma.at', daily_limit: 1 }).expect(200);
    const first = await act(id, 'read', {});
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const over = await act(id, 'read', {});
    expect(over.status).toBe(429);
    // The daily limit is not "browsers busy": the caller must not wait it out.
    expect(over.body.details ?? []).toEqual([]);
  });
});
