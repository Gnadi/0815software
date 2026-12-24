import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { IntegrationClient, type ModelChatInput, type ModelChatResult } from '@0815software/platform-clients';
import { createApp as createHubApp } from '../../../platform/ps-05-integration-hub/server/app.js';
import { openDb as openHubDb } from '../../../platform/ps-05-integration-hub/server/db.js';
import { loadKey } from '../../../platform/ps-05-integration-hub/server/crypto.js';
import { serviceCaller } from '../../../platform/ps-05-integration-hub/server/callers.js';
import type { FetchLike } from '../../../platform/ps-05-integration-hub/server/proxy.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createExternal } from '../server/external.js';
import { collectInbox } from '../server/inbox-rules.js';
import { createRunner } from '../server/runs.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * Connectors outside the stack, end to end with a REAL PS-05: a person
 * requests Microsoft 365, only `manage` sets it up and approves it, the person
 * connects their own account, and an agent reads their mail through the
 * gateway — Microsoft itself answered by a stand-in.
 */

const auth: AuthConfig = { username: 'admin', password: 'x', secret: 'agents-secret', ttlHours: 1, secureCookie: false };
const ORIGIN = 'https://agents.acme.example';
const servers: Server[] = [];
let hubUrl = '';
const graphSeen: string[] = [];

const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), headers: { get: (n: string) => (n === 'content-type' ? 'application/json' : null) } });
const braveSeen: string[] = [];
const drafts: Record<string, unknown>[] = [];
const toolsSeen: NonNullable<ModelChatInput['tools']>[] = [];
const microsoft: FetchLike = async (url, init) => {
  if (url.startsWith('https://api.search.brave.com/')) {
    braveSeen.push(new URL(url).searchParams.get('q') ?? '');
    return reply(200, { web: { results: [{ title: 'Förderung', url: 'https://foerder.example/digital', description: 'Bis zu 50 %' }] } });
  }
  if (url.endsWith('/oauth2/v2.0/token')) return reply(200, { access_token: 'ms-token', refresh_token: 'ms-refresh', expires_in: 3600 });
  if (url === 'https://graph.microsoft.com/v1.0/me/messages' && init.method === 'POST') {
    drafts.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>);
    return reply(201, { id: `draft-${drafts.length}`, webLink: 'https://outlook.office.com/draft' });
  }
  if (url.startsWith('https://graph.microsoft.com/v1.0/me/messages')) {
    graphSeen.push(init.headers.authorization ?? '');
    return reply(200, { value: [{ id: 'm1', subject: 'Angebot Müller', from: { emailAddress: { name: 'Eva', address: 'eva@kunde.example' } }, receivedDateTime: '2026-12-06T09:00:00Z', bodyPreview: '…' }] });
  }
  return reply(404, { error: { message: 'unknown' } });
};

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  hubUrl = await listen(
    createHubApp({
      db: openHubDb(':memory:'),
      auth: { username: 'hub', password: 'hub', secret: 'hub-secret', ttlHours: 1, secureCookie: false, callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['connectors'])] },
      encryptionKey: loadKey('33'.repeat(32)),
      webhookSecret: 'wh',
      fetchImpl: microsoft,
      selfBaseUrl: 'https://integrations.acme.example',
      gatewayReturnOrigins: [ORIGIN],
    }),
  );
});
afterAll(() => {
  for (const s of servers) s.close();
});

function stack() {
  const db = openDb(':memory:');
  const integration = new IntegrationClient({ baseUrl: hubUrl, serviceToken: 'agents-token', timeoutMs: 5_000 });
  const external = createExternal(integration);
  // Calls the first action it is offered with a query, then reports what it saw.
  const gateway: ModelGateway = {
    real: true,
    async models() {
      return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
    },
    async chat(input: ModelChatInput): Promise<ModelChatResult> {
      toolsSeen.push(input.tools ?? []);
      const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
      const last = input.messages[input.messages.length - 1]!;
      // The web search when it is offered, else the first action.
      const pick = input.tools?.find((t) => t.name === 'web__web_search') ?? input.tools?.[0];
      if (last.role === 'user' && pick) return { ...base, text: '', tool_calls: [{ id: 'c1', name: pick.name, arguments: { query: 'Angebot' } }], stop_reason: 'tool_calls' };
      return { ...base, text: `Gesehen: ${input.messages.filter((m) => m.role === 'tool').map((m) => m.content).join(' | ')}`, tool_calls: [], stop_reason: 'end' };
    },
  };
  const runner = createRunner({ db, gateway, tools: external as never });
  const app = createApp({ db, auth, gateway, runner, external, connectorApi: integration });
  const sessions = openSessions(db, auth);
  return {
    app,
    db,
    integration,
    drain: () => runner.drain(),
    as: (who: string, level: 'view' | 'edit' | 'manage') => `${COOKIE_NAME}=${sessions.create(who, level)}`,
  };
}

const agent = (tools: string[]) => ({ title: 'Post', goal: 'Was kam von Kunden?', instructions: '', model_id: 7, tools, run_budget_cents: null, default_schedule: { kind: 'manual' } });

/** The person's browser at Microsoft: PS-05 gets the code back and redirects home. */
async function signIn(s: ReturnType<typeof stack>, id: number, cookie: string): Promise<string> {
  const start = await request(s.app).post(`/api/connectors/${id}/connect`).set('Cookie', cookie).send({ return_to: `${ORIGIN}/` }).expect(200);
  const state = new URL(start.body.authorize_url as string).searchParams.get('state')!;
  const back = await fetch(`${hubUrl}/oauth/callback?code=c&state=${state}`, { redirect: 'manual' });
  return back.headers.get('location') ?? '';
}

describe('connectors outside the stack', () => {
  it('lets anyone request, only manage set up and approve, and a person read their own mail in a run', async () => {
    const s = stack();
    const ben = s.as('ben@acme.test', 'edit');
    const admin = s.as('anna@acme.test', 'manage');

    const asked = await request(s.app).post('/api/connectors').set('Cookie', ben).send({ name: 'Microsoft 365', kind: 'm365_graph', reason: 'Kundenpost lesen' }).expect(201);
    const id = asked.body.connector.id as number;
    // Approving is the admin's, and cannot be handed to edit.
    for (const [method, path] of [
      ['put', `/api/connectors/${id}/settings`],
      ['post', `/api/connectors/${id}/discover`],
      ['post', `/api/connectors/${id}/approve`],
      ['post', `/api/connectors/${id}/withdraw`],
      ['get', `/api/connectors/${id}`],
    ] as const) {
      expect((await request(s.app)[method](path).set('Cookie', ben).send({})).status).toBe(403);
    }

    await request(s.app).put(`/api/connectors/${id}/settings`).set('Cookie', admin).send({ tenant: 'acme.onmicrosoft.com', client_id: 'app-1', secret: 'app-secret' }).expect(200);
    await request(s.app).post(`/api/connectors/${id}/discover`).set('Cookie', admin).send({}).expect(200);
    const approved = await request(s.app).post(`/api/connectors/${id}/approve`).set('Cookie', admin).send({ actions: [{ name: 'mail_search' }, { name: 'mail_draft' }] }).expect(200);
    expect(approved.body.connector.version.approved_by).toBe('anna@acme.test');
    const events = (await request(s.app).get(`/api/connectors/${id}`).set('Cookie', admin).expect(200)).body.events as { type: string; actor: string }[];
    expect(events.map((e) => `${e.type}:${e.actor}`)).toEqual(['requested:ben@acme.test', 'configured:anna@acme.test', 'discovered:anna@acme.test', 'approved:anna@acme.test']);

    // Without the admin's set-up details: what it offers and whether I am connected.
    const mine = (await request(s.app).get('/api/connectors').set('Cookie', ben).expect(200)).body;
    expect(mine.connectors[0]).toMatchObject({ name: 'Microsoft 365', status: 'active', my_account: false });
    expect(JSON.stringify(mine)).not.toContain('app-1');

    expect(await signIn(s, id, ben)).toBe(`${ORIGIN}/?connector=${id}&connected=1`);
    const actions = (await request(s.app).get('/api/actions').set('Cookie', ben).expect(200)).body.actions as { name: string }[];
    // A writing action is offered too — as one a run only proposes.
    expect(actions.map((a: { name: string; access?: string }) => `${a.name}:${a.access}`)).toEqual(['m365.mail_draft:write', 'm365.mail_search:read']);

    const created = await request(s.app).post('/api/agents').set('Cookie', ben).send(agent(['m365.mail_search'])).expect(201);
    const run = await request(s.app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', ben).send({}).expect(202);
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', ben).expect(200)).body.run;
    expect(detail.status).toBe('succeeded');
    const tool = detail.steps.find((x: { kind: string }) => x.kind === 'tool');
    expect(tool.name).toBe('m365.mail_search');
    expect(tool.output).toContain('Angebot Müller');
    expect(graphSeen.at(-1)).toBe('Bearer ms-token');
    const calls = await s.integration.listGatewayCalls({ run_id: `mod-18:run-${run.body.run.id}` });
    expect(calls.calls).toEqual([expect.objectContaining({ action: 'mail_search', person: 'ben@acme.test', ok: true })]);

    // A published agent runs with the rights of whoever uses it: no account, no mail.
    await request(s.app).post(`/api/agents/${created.body.agent.id}/publish`).set('Cookie', ben).expect(200);
    const carl = s.as('carl@acme.test', 'view');
    const used = await request(s.app).post(`/api/agents/${created.body.agent.id}/use`).set('Cookie', carl).expect(201);
    const carlRun = await request(s.app).post(`/api/executions/${used.body.execution.id}/run`).set('Cookie', carl).send({}).expect(202);
    await s.drain();
    const carlDetail = (await request(s.app).get(`/api/runs/${carlRun.body.run.id}`).set('Cookie', carl).expect(200)).body.run;
    expect(carlDetail.steps.map((x: { kind: string }) => x.kind)).toEqual(['model']);
    expect(carlDetail.steps[0].input).toMatch(/Not available in this run: m365\.mail_search/);

    // Withdrawn: the next run fails that action with the reason, at once.
    await request(s.app).post(`/api/connectors/${id}/withdraw`).set('Cookie', admin).send({ reason: 'Test' }).expect(200);
    expect((await request(s.app).get('/api/actions').set('Cookie', ben).expect(200)).body.actions).toEqual([]);
  });

  it('turns a writing action into a proposal its person approves, edits or rejects — nothing is sent before', async () => {
    const s = stack();
    const admin = s.as('anna@acme.test', 'manage');
    const fritz = s.as('fritz@acme.test', 'edit');
    const id = (await request(s.app).post('/api/connectors').set('Cookie', admin).send({ name: 'M365 d', kind: 'm365_graph' }).expect(201)).body.connector.id as number;
    await request(s.app).put(`/api/connectors/${id}/settings`).set('Cookie', admin).send({ tenant: 'acme.onmicrosoft.com', client_id: 'app-1' }).expect(200);
    await request(s.app).post(`/api/connectors/${id}/discover`).set('Cookie', admin).send({}).expect(200);
    await request(s.app).post(`/api/connectors/${id}/approve`).set('Cookie', admin).send({ actions: [{ name: 'mail_search' }, { name: 'mail_draft' }] }).expect(200);
    await signIn(s, id, fritz);

    const created = await request(s.app).post('/api/agents').set('Cookie', fritz).send(agent(['m365.mail_draft'])).expect(201);
    const run = await request(s.app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', fritz).send({}).expect(202);
    const before = drafts.length;
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', fritz).expect(200)).body.run;
    expect(detail.status).toBe('succeeded');
    // The model was told it is a proposal, and what came back says so.
    expect(detail.steps[0].input).toMatch(/Actions marked PROPOSAL change something and are NOT carried out/);
    expect(toolsSeen.at(-1)?.find((t) => t.name === 'm365__mail_draft')?.description).toMatch(/^PROPOSAL — not carried out until fritz@acme\.test approves it/);
    expect(detail.steps.find((x: { kind: string }) => x.kind === 'tool').output).toMatch(/waiting_for_approval/);
    expect(drafts.length).toBe(before);

    const listed = (await request(s.app).get('/api/proposals?status=proposed').set('Cookie', fritz).expect(200)).body;
    expect(listed.total).toBe(1);
    const proposal = listed.proposals[0];
    expect(proposal).toMatchObject({ action: 'm365.mail_draft', title: 'Create a mail draft', status: 'proposed', arguments: { query: 'Angebot' }, agent_title: 'Post' });
    // It waits in the person's inbox.
    const inbox = collectInbox(s.db, 'fritz@acme.test', 'edit');
    expect(inbox.items.map((i: { id: string }) => i.id)).toContain(`proposal-${proposal.id}`);

    // Someone else's proposal does not exist for them; approving needs edit.
    expect((await request(s.app).get(`/api/proposals/${proposal.id}`).set('Cookie', admin)).status).toBe(404);
    expect((await request(s.app).post(`/api/proposals/${proposal.id}/approve`).set('Cookie', admin).send({})).status).toBe(404);
    expect((await request(s.app).post(`/api/proposals/${proposal.id}/approve`).set('Cookie', s.as('fritz@acme.test', 'view')).send({})).status).toBe(403);

    // As proposed it does not fit the action: PS-05 checks, it fails, nothing is sent.
    const failed = (await request(s.app).post(`/api/proposals/${proposal.id}/approve`).set('Cookie', fritz).send({}).expect(200)).body.proposal;
    expect(failed.status).toBe('failed');
    expect(failed.reason).toMatch(/to is required/);
    expect(drafts.length).toBe(before);

    // Corrected by the person, approved again: carried out once, with their account.
    const fixed = { to: ['eva@kunde.example'], subject: 'Ihr Angebot', body: 'Guten Tag, anbei …' };
    const done = (await request(s.app).post(`/api/proposals/${proposal.id}/approve`).set('Cookie', fritz).send({ arguments: fixed }).expect(200)).body.proposal;
    expect(done.status).toBe('executed');
    expect(done.events.map((e: { type: string; actor: string }) => `${e.type}:${e.actor}`)).toEqual([
      'proposed:runner',
      'approved:fritz@acme.test',
      'failed:fritz@acme.test',
      'approved:fritz@acme.test',
      'executed:fritz@acme.test',
    ]);
    expect(drafts.at(-1)).toMatchObject({ subject: 'Ihr Angebot', toRecipients: [{ emailAddress: { address: 'eva@kunde.example' } }] });
    expect((await request(s.app).post(`/api/proposals/${proposal.id}/approve`).set('Cookie', fritz).send({})).status).toBe(409);
    const calls = await s.integration.listGatewayCalls({ run_id: `mod-18:proposal-${proposal.id}` });
    expect(calls.calls.map((c) => `${c.action}:${c.ok}`)).toEqual(['mail_draft:true', 'mail_draft:false']);

    // A second run: rejected, never sent; rejecting is open to view.
    const second = await request(s.app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', fritz).send({}).expect(202);
    await s.drain();
    const next = (await request(s.app).get(`/api/proposals?run_id=${second.body.run.id}`).set('Cookie', fritz).expect(200)).body.proposals[0];
    const rejected = (await request(s.app).post(`/api/proposals/${next.id}/reject`).set('Cookie', s.as('fritz@acme.test', 'view')).send({ reason: 'nicht nötig' }).expect(200)).body.proposal;
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'nicht nötig' });
    expect((await request(s.app).post(`/api/proposals/${next.id}/approve`).set('Cookie', fritz).send({ arguments: fixed })).status).toBe(409);
  });

  it('PS-05 refuses a writing action that was not approved by its person', async () => {
    const s = stack();
    const catalogue = await s.integration.gatewayCatalogue('fritz@acme.test');
    const draft = catalogue.actions.find((a) => a.action === 'm365.mail_draft' && a.ready)!;
    const args = { to: ['x@y.example'], subject: 's', body: 'b' };
    for (const approved_by of [undefined, 'anna@acme.test']) {
      await expect(s.integration.callAction({ connector_id: draft.connector_id, action: 'mail_draft', arguments: args, person: 'fritz@acme.test', approved_by })).rejects.toMatchObject({ status: 409 });
    }
  });

  it('lets a person remove their own account, and only manage someone else’s', async () => {
    const s = stack();
    const admin = s.as('anna@acme.test', 'manage');
    const dora = s.as('dora@acme.test', 'view');
    const id = (await request(s.app).post('/api/connectors').set('Cookie', admin).send({ name: 'M365 b', kind: 'm365_graph' }).expect(201)).body.connector.id as number;
    await request(s.app).put(`/api/connectors/${id}/settings`).set('Cookie', admin).send({ tenant: 'acme.onmicrosoft.com', client_id: 'app-1' }).expect(200);
    await signIn(s, id, dora);
    expect((await request(s.app).delete(`/api/connectors/${id}/accounts/dora@acme.test`).set('Cookie', dora)).status).toBe(403);
    await request(s.app).delete(`/api/connectors/${id}/account`).set('Cookie', dora).expect(204);
    expect((await request(s.app).delete(`/api/connectors/${id}/account`).set('Cookie', dora)).status).toBe(404);
  });

  it('searches the web for a run without company data, counts the price, and refuses it to a run with', async () => {
    const s = stack();
    const admin = s.as('anna@acme.test', 'manage');
    const eva = s.as('eva@acme.test', 'edit');
    const id = (await request(s.app).post('/api/connectors').set('Cookie', eva).send({ name: 'Web', kind: 'web', reason: 'Förderungen recherchieren' }).expect(201)).body.connector.id as number;
    // The rule is the admin's like any approval.
    expect((await request(s.app).put(`/api/connectors/${id}/settings`).set('Cookie', eva).send({ site_rule: 'public' })).status).toBe(403);
    await request(s.app)
      .put(`/api/connectors/${id}/settings`)
      .set('Cookie', admin)
      .send({ search_provider: 'brave', secret: 'brave-key', search_price_microcents: 2_000_000, with_company_data: true, allowed_sites: ['wko.at'] })
      .expect(200);
    await request(s.app).post(`/api/connectors/${id}/discover`).set('Cookie', admin).send({}).expect(200);
    await request(s.app).post(`/api/connectors/${id}/approve`).set('Cookie', admin).send({ actions: [{ name: 'web_search' }, { name: 'web_read' }] }).expect(200);

    const research = await request(s.app).post('/api/agents').set('Cookie', eva).send(agent(['web.web_search'])).expect(201);
    const run = await request(s.app).post(`/api/executions/${research.body.execution.id}/run`).set('Cookie', eva).send({}).expect(202);
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', eva).expect(200)).body.run;
    expect(detail.status).toBe('succeeded');
    expect(detail.steps.find((x: { kind: string }) => x.kind === 'tool').output).toContain('foerder.example');
    // Two cents for the search, in the run's cost (invariant 1).
    expect(detail.cost_cents).toBe(2);
    expect(braveSeen).toEqual(['Angebot']);

    // The same search in an agent that may also read company data: refused before Brave hears of it.
    const m365 = (await request(s.app).post('/api/connectors').set('Cookie', admin).send({ name: 'M365 c', kind: 'm365_graph' }).expect(201)).body.connector.id as number;
    await request(s.app).put(`/api/connectors/${m365}/settings`).set('Cookie', admin).send({ tenant: 'acme.onmicrosoft.com', client_id: 'app-1' }).expect(200);
    await request(s.app).post(`/api/connectors/${m365}/discover`).set('Cookie', admin).send({}).expect(200);
    await request(s.app).post(`/api/connectors/${m365}/approve`).set('Cookie', admin).send({ actions: [{ name: 'mail_search' }] }).expect(200);
    const mixed = await request(s.app).post('/api/agents').set('Cookie', eva).send(agent(['web.web_search', 'web.web_read', 'm365.mail_search'])).expect(201);
    const mixedRun = await request(s.app).post(`/api/executions/${mixed.body.execution.id}/run`).set('Cookie', eva).send({}).expect(202);
    await s.drain();
    const mixedDetail = (await request(s.app).get(`/api/runs/${mixedRun.body.run.id}`).set('Cookie', eva).expect(200)).body.run;
    expect(mixedDetail.steps.find((x: { kind: string }) => x.kind === 'tool').output).toMatch(/Searching is not available in a run that also reads company data/);
    expect(braveSeen).toEqual(['Angebot']);
  });

  it('says why without a gateway', async () => {
    const db = openDb(':memory:');
    const app = createApp({ db, auth });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('anna@acme.test', 'manage')}`;
    expect((await request(app).get('/api/connectors').set('Cookie', cookie).expect(200)).body).toEqual({ available: false, connectors: [] });
    expect((await request(app).post('/api/connectors').set('Cookie', cookie).send({ name: 'x', kind: 'mcp' })).status).toBe(503);
  });
});
