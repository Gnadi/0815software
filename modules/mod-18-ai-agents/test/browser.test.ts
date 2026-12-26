import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type express from 'express';
import request from 'supertest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrowserClient, IntegrationClient, type ModelChatInput, type ModelChatResult } from '@0815software/platform-clients';
import { createApp as createHubApp } from '../../../platform/ps-05-integration-hub/server/app.js';
import { openDb as openHubDb } from '../../../platform/ps-05-integration-hub/server/db.js';
import { loadKey } from '../../../platform/ps-05-integration-hub/server/crypto.js';
import { serviceCaller as hubCaller } from '../../../platform/ps-05-integration-hub/server/callers.js';
import { createApp as createBrowserApp } from '../../../platform/ps-13-browser/server/app.js';
import { openDb as openBrowserDb } from '../../../platform/ps-13-browser/server/db.js';
import { serviceCaller as browserCaller } from '../../../platform/ps-13-browser/server/callers.js';
import { fakeEngine } from '../../../platform/ps-13-browser/test/fake-engine.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createExternal } from '../server/external.js';
import { createRunner } from '../server/runs.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * The visible browser end to end — MOD-18, a real PS-05 and a real PS-13
 * over a scripted web: the admin approves the browser connector with its
 * login list; an agent runs into a sign-in page and WAITS; its person is told,
 * watches, takes over, signs in and gives the browser back; the run goes on
 * from the signed-in page. Nobody else sees that browser, and it closes with
 * the run.
 */

const auth: AuthConfig = { username: 'admin', password: 'x', secret: 'agents-secret', ttlHours: 1, secureCookie: false };
const servers: Server[] = [];
let hubUrl = '';
let browserUrl = '';
const engine = fakeEngine({
  'https://portal.example.at/': {
    text: 'Portal [ref=e1] Anmelden [ref=e5]',
    elements: { e5: { label: 'Anmelden', goes: 'https://portal.example.at/login' } },
  },
  'https://portal.example.at/login': {
    text: 'Anmeldung [ref=p1]',
    password: true,
    cookie: 'sid=evas-sitzung',
    elements: { p1: { label: 'Passwort', secret: 'password' }, signin: { goes: 'https://portal.example.at/konto' } },
  },
  'https://portal.example.at/konto': { text: 'Kontostand: 1.234,00 €' },
});

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  browserUrl = await listen(
    createBrowserApp({
      db: openBrowserDb(':memory:'),
      auth: { username: 'b', password: 'b', secret: 'b', ttlHours: 1, secureCookie: false, callers: [browserCaller('ps-05-integration-hub', 'hub-token', ['sessions']), browserCaller('mod-18-ai-agents', 'agents-watch', ['watch', 'login-sites'])] },
      engine: engine.engine,
    }),
  );
  hubUrl = await listen(
    createHubApp({
      db: openHubDb(':memory:'),
      auth: { username: 'hub', password: 'hub', secret: 'hub-secret', ttlHours: 1, secureCookie: false, callers: [hubCaller('mod-18-ai-agents', 'agents-token', ['connectors'])] },
      encryptionKey: loadKey('33'.repeat(32)),
      webhookSecret: 'wh',
      selfBaseUrl: 'https://integrations.acme.example',
      browser: { url: browserUrl, token: 'hub-token' },
    }),
  );
});
afterAll(() => {
  for (const s of servers) s.close();
});

/** Opens the portal, clicks "Anmelden", then reports what the last page said. */
const gateway: ModelGateway = {
  real: true,
  async models() {
    return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
  },
  async chat(input: ModelChatInput): Promise<ModelChatResult> {
    const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
    const tools = input.messages.filter((m) => m.role === 'tool');
    if (tools.length === 0) return { ...base, text: '', tool_calls: [{ id: 'c1', name: 'browser__open', arguments: { url: 'https://portal.example.at/' } }], stop_reason: 'tool_calls' };
    if (tools.length === 1) return { ...base, text: '', tool_calls: [{ id: 'c2', name: 'browser__click', arguments: { ref: 'e5' } }], stop_reason: 'tool_calls' };
    return { ...base, text: `Gesehen: ${tools.at(-1)!.content}`, tool_calls: [], stop_reason: 'end' };
  },
};

describe('the visible browser', () => {
  it('waits for its person to sign in, shows only them the screen, and goes on after they give it back', async () => {
    const db = openDb(':memory:');
    const integration = new IntegrationClient({ baseUrl: hubUrl, serviceToken: 'agents-token', timeoutMs: 30_000 });
    const told: { person: string; session: number; reason: string }[] = [];
    const external = createExternal(integration, { onBrowserWait: (run, w) => told.push({ person: run.person, session: w.session, reason: w.reason }) });
    const runner = createRunner({ db, gateway, tools: external as never });
    const screens = new BrowserClient({ baseUrl: browserUrl, serviceToken: 'agents-watch' });
    const app = createApp({ db, auth, gateway, runner, external, connectorApi: integration, screens });
    const sessions = openSessions(db, auth);
    const as = (who: string, level: 'view' | 'edit' | 'manage') => `${COOKIE_NAME}=${sessions.create(who, level)}`;
    const admin = as('anna@acme.test', 'manage');
    const eva = as('eva@acme.test', 'view');
    const max = as('max@acme.test', 'edit');

    // Approved by the admin, with the login list.
    const id = (await request(app).post('/api/connectors').set('Cookie', admin).send({ name: 'Browser', kind: 'browser' }).expect(201)).body.connector.id;
    await request(app).put(`/api/connectors/${id}/settings`).set('Cookie', admin).send({ login_sites: ['portal.example.at'] }).expect(200);
    await request(app).post(`/api/connectors/${id}/discover`).set('Cookie', admin).send({}).expect(200);
    await request(app).post(`/api/connectors/${id}/approve`).set('Cookie', admin).send({ actions: [{ name: 'open' }, { name: 'click' }] }).expect(200);

    const created = await request(app)
      .post('/api/agents')
      .set('Cookie', admin)
      .send({ title: 'Kontostand', goal: 'Lies den Kontostand im Portal.', instructions: '', model_id: 7, tools: ['browser.open', 'browser.click'], run_budget_cents: null, default_schedule: { kind: 'manual' } })
      .expect(201);
    await request(app).post(`/api/agents/${created.body.agent.id}/publish`).set('Cookie', admin).expect(200);
    // Eva uses the published agent for herself, with `view`: the browser is hers.
    const used = await request(app).post(`/api/agents/${created.body.agent.id}/use`).set('Cookie', eva).expect(201);
    const run = (await request(app).post(`/api/executions/${used.body.execution.id}/run`).set('Cookie', eva).send({}).expect(202)).body.run.id;
    const drained = runner.drain();

    // The run stops at the sign-in page and tells Eva.
    let screen: { id: number; state: string; run_id: number } | undefined;
    for (let i = 0; i < 100 && screen?.state !== 'needs_person'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      screen = (await request(app).get('/api/screens').set('Cookie', eva).expect(200)).body.screens[0];
    }
    expect(screen).toMatchObject({ state: 'needs_person', run_id: run });
    expect(told).toEqual([{ person: 'eva@acme.test', session: screen!.id, reason: 'login' }]);
    const view = (await request(app).get(`/api/screens/${screen!.id}`).set('Cookie', eva).expect(200)).body.screen;
    expect(view.waiting).toMatchObject({ reason: 'login', host: 'portal.example.at', login_allowed: true });
    expect((await request(app).get(`/api/screens/${screen!.id}/frame`).set('Cookie', eva).expect(200)).body.frame).toBeTruthy();

    // Not Max's, not the admin's: their screen list is empty and the browser a 404.
    expect((await request(app).get('/api/screens').set('Cookie', max).expect(200)).body.screens).toEqual([]);
    expect((await request(app).post(`/api/screens/${screen!.id}/takeover`).set('Cookie', admin).send({})).status).toBe(404);
    expect((await request(app).get(`/api/screens/${screen!.id}/frame`).set('Cookie', max)).status).toBe(404);

    await request(app).post(`/api/screens/${screen!.id}/takeover`).set('Cookie', eva).send({}).expect(200);
    await request(app).post(`/api/screens/${screen!.id}/input`).set('Cookie', eva).send({ event: { type: 'text', text: 'evas-passwort' } }).expect(204);
    await request(app).post(`/api/screens/${screen!.id}/input`).set('Cookie', eva).send({ event: { type: 'key', key: 'Enter' } }).expect(204);
    // …and asks to be remembered for this agent's next runs.
    await request(app).post(`/api/screens/${screen!.id}/give-back`).set('Cookie', eva).send({ remember: true }).expect(200);
    await drained;

    const detail = (await request(app).get(`/api/runs/${run}`).set('Cookie', eva).expect(200)).body.run;
    expect(detail.status).toBe('succeeded');
    expect(detail.steps.filter((s: { kind: string }) => s.kind === 'tool').at(-1).output).toMatch(/Kontostand: 1\.234,00 €/);
    // The password went to the browser and nowhere else: not into the run, not into the history.
    expect(JSON.stringify(detail)).not.toContain('evas-passwort');
    const after = (await request(app).get(`/api/screens/${screen!.id}`).set('Cookie', eva).expect(200)).body.screen;
    expect(JSON.stringify(after.events)).not.toContain('evas-passwort');
    // The run is over: so is its browser.
    expect(after.state).toBe('closed');
    expect(engine.log).toContain('closed');

    // Remembered: Eva sees which agent is signed in where — never the cookie — and Max sees nothing.
    const mine = (await request(app).get('/api/sign-ins').set('Cookie', eva).expect(200)).body;
    expect(mine.sign_ins).toEqual([expect.objectContaining({ agent_title: 'Kontostand', host: 'portal.example.at' })]);
    expect(JSON.stringify(mine)).not.toContain('evas-sitzung');
    expect((await request(app).get('/api/sign-ins').set('Cookie', max).expect(200)).body.sign_ins).toEqual([]);

    // The agent's next run starts signed in.
    const opened = engine.opened.length;
    const second = (await request(app).post(`/api/executions/${used.body.execution.id}/run`).set('Cookie', eva).send({}).expect(202)).body.run.id;
    const again = runner.drain();
    let next: { id: number; state: string; run_id: number } | undefined;
    for (let i = 0; i < 100 && next?.state !== 'needs_person'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      next = (await request(app).get('/api/screens').set('Cookie', eva).expect(200)).body.screens.find((x: { run_id: number }) => x.run_id === second);
    }
    expect(engine.opened.length).toBe(opened + 1);
    expect(engine.opened.at(-1)!.storageState).toContain('evas-sitzung');
    await request(app).post(`/api/screens/${next!.id}/stop`).set('Cookie', eva).send({}).expect(200);
    await again;

    // Max cannot delete it; Eva can.
    expect((await request(app).delete(`/api/sign-ins/${mine.sign_ins[0].id}`).set('Cookie', max)).status).toBe(404);
    await request(app).delete(`/api/sign-ins/${mine.sign_ins[0].id}`).set('Cookie', eva).expect(204);
    expect((await request(app).get('/api/sign-ins').set('Cookie', eva).expect(200)).body.sign_ins).toEqual([]);
  });

  it('lets only the admin see and block sign-in websites, under their own name', async () => {
    const db = openDb(':memory:');
    const screens = new BrowserClient({ baseUrl: browserUrl, serviceToken: 'agents-watch' });
    const app = createApp({ db, auth, gateway, screens });
    const sessions = openSessions(db, auth);
    const admin = `${COOKIE_NAME}=${sessions.create('anna@acme.test', 'manage')}`;
    const max = `${COOKIE_NAME}=${sessions.create('max@acme.test', 'edit')}`;

    expect((await request(app).get('/api/login-sites').set('Cookie', max)).status).toBe(403);
    expect((await request(app).post('/api/login-sites/block').set('Cookie', max).send({ host: 'shop.example' })).status).toBe(403);

    await request(app).post('/api/login-sites/block').set('Cookie', admin).send({ host: 'shop.example' }).expect(200);
    const listed = (await request(app).get('/api/login-sites').set('Cookie', admin).expect(200)).body;
    expect(listed.available).toBe(true);
    expect(listed.blocked).toEqual([expect.objectContaining({ host: 'shop.example', blocked_by: 'anna@acme.test' })]);

    await request(app).post('/api/login-sites/unblock').set('Cookie', admin).send({ host: 'shop.example' }).expect(200);
    expect((await request(app).get('/api/login-sites').set('Cookie', admin).expect(200)).body.blocked).toEqual([]);
  });

  it('says why when there is no browser service', async () => {
    const db = openDb(':memory:');
    const app = createApp({ db, auth, gateway });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('eva@acme.test', 'view')}`;
    expect((await request(app).get('/api/screens').set('Cookie', cookie).expect(200)).body).toEqual({ available: false, screens: [] });
    expect((await request(app).post('/api/screens/1/takeover').set('Cookie', cookie).send({})).status).toBe(503);
  });
});
