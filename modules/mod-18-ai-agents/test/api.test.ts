import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel, ModelChatInput, ModelChatResult } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { COOKIE_NAME, openSessions, type AuthConfig, type SessionCheck } from '../server/auth.js';
import { moduleSummary } from '../server/summary.js';
import { collectInbox } from '../server/inbox-rules.js';
import { validateSummary } from '../shared/summary.js';
import { demoGateway, type ModelGateway } from '../server/ai.js';
import { createProposal } from '../server/proposals.js';
import { addEvent, createRunner, handlesPersonalData, purgeOldRuns, queueRun, type Runner, type ToolHost } from '../server/runs.js';
import type { Connectors } from '../server/connectors.js';

/**
 * MOD-18 end to end through the real app: what an agent, a run and a report
 * guarantee, and who may do what — proven against the routes, not only the
 * policy.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;
let app: Express;
let runner: Runner;

const as = (access: AccessLevel, actor = 'ada@example') => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;

/** A ToolHost as the connectors: what it offers is also what the form may name. */
function asConnectors(host: ToolHost): Connectors {
  return {
    ...host,
    async catalogue() {
      const specs = await host.tools({ person: '', executionId: 0, runId: 0, companyData: true }, ['support-tickets.tickets_due']);
      return { actions: specs.map((t) => ({ name: t.name, module: 'support-tickets', module_label: 'Support', title: t.name, description: t.description })), problems: [] };
    },
    links: [],
    refresh() {},
    async forget() {},
  };
}

function build(options: { gateway?: ModelGateway; tools?: ToolHost; check?: SessionCheck | null } = {}) {
  const gateway = options.gateway ?? demoGateway;
  runner = createRunner({ db, gateway, tools: options.tools, check: options.check ?? null });
  app = createApp({ db, auth, gateway, runner, connectors: options.tools ? asConnectors(options.tools) : null, checkSession: options.check ?? null });
}

beforeEach(() => {
  db = openDb(':memory:');
  build();
});

const definition = (over: Record<string, unknown> = {}) => ({
  title: 'Offene Tickets',
  goal: 'Welche Tickets laufen diese Woche aus der Frist?',
  instructions: '',
  model_id: 0,
  tools: [],
  run_budget_cents: null,
  default_schedule: { kind: 'manual' },
  ...over,
});

async function newAgent(actor = 'ada@example', over: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/agents').set('Cookie', as('edit', actor)).send(definition(over)).expect(201);
  return res.body as { agent: { id: number; version: number }; execution: { id: number } };
}

async function runNow(executionId: number, actor = 'ada@example') {
  const res = await request(app).post(`/api/executions/${executionId}/run`).set('Cookie', as('view', actor)).send({}).expect(202);
  await runner.drain();
  return (await request(app).get(`/api/runs/${res.body.run.id}`).set('Cookie', as('view', actor)).expect(200)).body.run;
}

/** A PS-04 stand-in: one approved model, answers from a script. */
function fakeModel(answer: (input: ModelChatInput, turn: number) => Partial<ModelChatResult> | Error): ModelGateway & { calls: ModelChatInput[] } {
  const calls: ModelChatInput[] = [];
  return {
    real: true,
    calls,
    async models() {
      return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
    },
    async chat(input) {
      calls.push(input);
      const a = answer(input, calls.length - 1);
      if (a instanceof Error) throw a;
      return { id: calls.length, model_id: 7, provider: 'mock', model: 'firmenmodell', text: '', tool_calls: [], stop_reason: 'end', usage: { prompt_tokens: 10, completion_tokens: 5 }, cost_microcents: 0, ...a };
    },
  };
}

describe('signing in', () => {
  it('the local admin signs in and manages', async () => {
    const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(200);
    expect(res.body).toEqual({ ok: true, username: 'admin', access: 'manage' });
  });
});

describe('agents', () => {
  it('saves what was sent, checked, with the owner’s own execution', async () => {
    const { agent, execution } = await newAgent();
    expect(agent).toMatchObject({ owner: 'ada@example', visibility: 'private', version: 1, title: 'Offene Tickets' });
    const mine = (await request(app).get('/api/executions').set('Cookie', as('view')).expect(200)).body.executions;
    expect(mine).toEqual([expect.objectContaining({ id: execution.id, agent_title: 'Offene Tickets', version: 1, next_run_at: null, last_run: null })]);
  });

  it('refuses a blank goal, an unknown model, a schedule too tight and decisions about people', async () => {
    const cookie = as('edit');
    // `default_schedule.cron` counts as `default_schedule`: the form shows it there.
    const fields = async (over: Record<string, unknown>) =>
      ((await request(app).post('/api/agents').set('Cookie', cookie).send(definition(over)).expect(422)).body.details as { field: string }[]).map((d) => d.field.split('.')[0]);
    expect(await fields({ goal: '  ' })).toContain('goal');
    expect(await fields({ model_id: 99 })).toContain('model_id');
    expect(await fields({ default_schedule: { kind: 'cron', cron: '*/5 * * * *' } })).toContain('default_schedule');
    expect(await fields({ default_schedule: { kind: 'cron', cron: 'CRON_TZ=Nowhere/City 0 8 * * *' } })).toContain('default_schedule');
    expect(await fields({ goal: 'Bewerber vorsortieren und die besten fünf nennen' })).toContain('goal');
    // No connectors in this stack: no action can be named.
    expect(await fields({ tools: ['inventory-management.stock_low'] })).toContain('tools');
  });

  it('a change is a new version; the owner moves along, a colleague keeps theirs until they take it', async () => {
    const { agent, execution } = await newAgent();
    await request(app).post(`/api/agents/${agent.id}/publish`).set('Cookie', as('edit')).expect(200);
    const bob = (await request(app).post(`/api/agents/${agent.id}/use`).set('Cookie', as('view', 'bob@example')).expect(201)).body.execution;

    await request(app).put(`/api/agents/${agent.id}`).set('Cookie', as('edit')).send(definition({ goal: 'Nur die dringenden' })).expect(200);
    const ada = (await request(app).get('/api/executions').set('Cookie', as('view')).expect(200)).body.executions[0];
    expect(ada).toMatchObject({ id: execution.id, version: 2, newer_version: null });
    let bobs = (await request(app).get('/api/executions').set('Cookie', as('view', 'bob@example')).expect(200)).body.executions[0];
    expect(bobs).toMatchObject({ id: bob.id, version: 1, newer_version: 2 });

    // Bob's run is version 1's goal, not what Ada saved since.
    const run = await runNow(bob.id, 'bob@example');
    expect(run).toMatchObject({ status: 'succeeded', version: 1 });
    const report = (await request(app).get(`/api/reports/${run.report_id}`).set('Cookie', as('view', 'bob@example')).expect(200)).body.report;
    expect(report.content).toContain('Welche Tickets laufen');

    await request(app).patch(`/api/executions/${bob.id}`).set('Cookie', as('view', 'bob@example')).send({ adopt_version: true }).expect(200);
    bobs = (await request(app).get('/api/executions').set('Cookie', as('view', 'bob@example')).expect(200)).body.executions[0];
    expect(bobs).toMatchObject({ version: 2, newer_version: null });
  });

  it('only its owner changes or publishes an agent; others do not even see a private one', async () => {
    const { agent } = await newAgent();
    await request(app).get(`/api/agents/${agent.id}`).set('Cookie', as('edit', 'bob@example')).expect(404);
    await request(app).put(`/api/agents/${agent.id}`).set('Cookie', as('edit', 'bob@example')).send(definition()).expect(404);
    await request(app).post(`/api/agents/${agent.id}/publish`).set('Cookie', as('edit', 'bob@example')).expect(404);
    await request(app).post(`/api/agents/${agent.id}/use`).set('Cookie', as('view', 'bob@example')).expect(404);
  });

  it('`view` uses agents from the catalogue but does not create one', async () => {
    await request(app).post('/api/agents').set('Cookie', as('view')).send(definition()).expect(403);
    const { agent } = await newAgent();
    await request(app).post(`/api/agents/${agent.id}/publish`).set('Cookie', as('edit')).expect(200);
    await request(app).post(`/api/agents/${agent.id}/use`).set('Cookie', as('view', 'bob@example')).expect(201);
    await request(app).post(`/api/agents/${agent.id}/use`).set('Cookie', as('view', 'bob@example')).expect(409);
  });

  it('the admin withdraws a published agent, saying why — it stops for everyone who took it, not for its owner', async () => {
    const { agent, execution } = await newAgent();
    await request(app).post(`/api/agents/${agent.id}/publish`).set('Cookie', as('edit')).expect(200);
    const bob = (await request(app).post(`/api/agents/${agent.id}/use`).set('Cookie', as('view', 'bob@example')).expect(201)).body.execution;

    await request(app).post(`/api/agents/${agent.id}/withdraw`).set('Cookie', as('edit', 'eve@example')).send({ reason: 'x' }).expect(403);
    await request(app).post(`/api/agents/${agent.id}/withdraw`).set('Cookie', as('manage', 'boss@example')).send({}).expect(422);
    await request(app).post(`/api/agents/${agent.id}/withdraw`).set('Cookie', as('manage', 'boss@example')).send({ reason: 'Liest Gehälter' }).expect(200);

    expect((await request(app).get('/api/agents?scope=catalogue').set('Cookie', as('view', 'bob@example')).expect(200)).body.agents).toEqual([]);
    await request(app).post(`/api/executions/${bob.id}/run`).set('Cookie', as('view', 'bob@example')).send({}).expect(409);
    await request(app).post(`/api/agents/${agent.id}/publish`).set('Cookie', as('edit')).expect(409);
    expect((await runNow(execution.id)).status).toBe('succeeded');
  });

  it('`all` is for manage only', async () => {
    await request(app).get('/api/agents?scope=all').set('Cookie', as('edit')).expect(403);
    await request(app).get('/api/agents?scope=all').set('Cookie', as('manage', 'boss@example')).expect(200);
  });
});

describe('runs', () => {
  it('a run is its events and its steps; the demo model writes a report labelled as a demo', async () => {
    const { execution } = await newAgent();
    const run = await runNow(execution.id);
    expect(run).toMatchObject({ status: 'succeeded', trigger: 'manual', cost_cents: 0 });
    expect(run.events.map((e: { type: string }) => e.type)).toEqual(['queued', 'running', 'succeeded']);
    expect(run.steps).toEqual([expect.objectContaining({ seq: 1, kind: 'model' })]);
    const report = (await request(app).get(`/api/reports/${run.report_id}`).set('Cookie', as('view')).expect(200)).body.report;
    expect(report.content).toContain('Result (demo model)');
    expect(() => db.prepare("UPDATE run_events SET type = 'failed'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM run_steps').run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE reports SET content = 'anders'").run()).toThrow(/never changes/);
  });

  it('a run is its person’s alone — nobody else reads, cancels or starts it', async () => {
    const { execution } = await newAgent();
    const run = await runNow(execution.id);
    await request(app).get(`/api/runs/${run.id}`).set('Cookie', as('manage', 'boss@example')).expect(404);
    await request(app).post(`/api/runs/${run.id}/cancel`).set('Cookie', as('manage', 'boss@example')).expect(404);
    await request(app).post(`/api/executions/${execution.id}/run`).set('Cookie', as('manage', 'boss@example')).send({}).expect(404);
    await request(app).post(`/api/runs/${run.id}/cancel`).set('Cookie', as('view')).expect(409);
    expect((await request(app).get('/api/runs').set('Cookie', as('view', 'boss@example')).expect(200)).body.runs).toEqual([]);
  });

  it('continues a report cut off at the limit, and says so when it stays cut off', async () => {
    const model = fakeModel((_input, turn) => (turn === 0 ? { stop_reason: 'length', text: '## Offene Tick' } : { text: 'ets\n\nDrei.' }));
    build({ gateway: model });
    const { execution } = await newAgent('ada@example', { model_id: 7 });
    const report = async (runId: number) => {
      const { reports } = (await request(app).get('/api/reports').set('Cookie', as('view')).expect(200)).body;
      const id = reports.find((r: { run_id: number }) => r.run_id === runId).id;
      return (await request(app).get(`/api/reports/${id}`).set('Cookie', as('view')).expect(200)).body.report.content as string;
    };
    const run = await runNow(execution.id);
    expect(run.status).toBe('succeeded');
    expect(await report(run.id)).toBe('## Offene Tickets\n\nDrei.');
    expect(model.calls[0]!.max_tokens).toBeGreaterThanOrEqual(4000);
    expect(model.calls[1]!.messages.slice(-2)).toMatchObject([{ role: 'assistant', content: '## Offene Tick' }, { role: 'user' }]);

    build({ gateway: fakeModel(() => ({ stop_reason: 'length', text: 'x' })) });
    const endless = await newAgent('ada@example', { model_id: 7 });
    const cut = await runNow(endless.execution.id);
    expect(cut.steps).toHaveLength(4);
    expect(await report(cut.id)).toMatch(/^> \*\*Incomplete:/);
  });

  it('fails, with the reason, when the model declines — an empty report is no result', async () => {
    build({ gateway: fakeModel(() => ({ stop_reason: 'refused', text: '' })) });
    const { execution } = await newAgent('ada@example', { model_id: 7 });
    const run = await runNow(execution.id);
    expect(run.status).toBe('failed');
    expect(JSON.stringify(run)).toContain('declined');
  });

  it('uses actions, records each step and its cost, and stops at the run’s budget', async () => {
    const tools: ToolHost = {
      async tools() {
        return [{ name: 'support-tickets.tickets_due', description: 'Tickets due', input_schema: { type: 'object' } }];
      },
      async call(run, name) {
        return { output: JSON.stringify({ person: run.person, name, due: 3 }), costMicrocents: 0 };
      },
    };
    const model = fakeModel((_input, turn) =>
      turn === 0 ? { stop_reason: 'tool_calls', tool_calls: [{ id: 'c1', name: 'support-tickets__tickets_due', arguments: {} }], cost_microcents: 400_000 } : { text: '3 Tickets.', cost_microcents: 400_000 },
    );
    build({ gateway: model, tools });
    const { execution } = await newAgent('ada@example', { model_id: 7, tools: ['support-tickets.tickets_due'] });
    const run = await runNow(execution.id);
    expect(run).toMatchObject({ status: 'succeeded', cost_cents: 1 });
    expect(run.steps.map((s: { kind: string; name: string }) => `${s.kind}:${s.name}`)).toEqual(['model:firmenmodell', 'tool:support-tickets.tickets_due', 'model:firmenmodell']);
    expect(JSON.parse(JSON.parse(run.steps[1].output))).toMatchObject({ person: 'ada@example', due: 3 });
    // The model runs as its person, and each turn has its own idempotency key.
    // No key a restored database could hand out again: the run's number is not enough.
    expect(model.calls.map((c) => c.actor)).toEqual(['ada@example', 'ada@example']);
    const keys = model.calls.map((c) => c.idempotency_key!);
    expect(keys[0]).toMatch(new RegExp(`^mod-18:run-${run.id}-[0-9a-f-]{36}:turn-0$`));
    expect(keys[1]).toBe(keys[0]!.replace(/0$/, '1'));

    // 0.6 cents a turn against a budget of 1: the second turn crosses it.
    build({ gateway: fakeModel((_input, turn) => (turn % 2 === 0 ? { stop_reason: 'tool_calls', tool_calls: [{ id: 'c1', name: 'support-tickets__tickets_due', arguments: {} }], cost_microcents: 600_000 } : { text: 'x', cost_microcents: 600_000 })), tools });
    const { execution: tight } = await newAgent('ada@example', { title: 'Knapp', model_id: 7, tools: ['support-tickets.tickets_due'], run_budget_cents: 1 });
    const stopped = await runNow(tight.id);
    expect(stopped).toMatchObject({ status: 'failed', report_id: null });
    expect(stopped.reason).toMatch(/budget/);
  });

  it('names a class instead of a model: PS-04 picks, a scheduled run waits behind people', async () => {
    const model = Object.assign(fakeModel(() => ({ text: 'Erledigt.' })), {
      async tiers() {
        return [{ tier: 'small' as const, models: ['Qwen 3.5 4B (local)'], local: true }];
      },
    });
    build({ gateway: model });
    const listed = (await request(app).get('/api/models').set('Cookie', as('view')).expect(200)).body;
    expect(listed.tiers).toEqual([{ tier: 'small', models: ['Qwen 3.5 4B (local)'], local: true }]);

    const { agent, execution } = await newAgent('ada@example', { model_id: 7, tier: 'small' });
    // The class wins and the model is dropped: one of the two runs, and the form says which.
    expect(agent).toMatchObject({ tier: 'small', model_id: null });
    await runNow(execution.id);
    expect(model.calls[0]).toMatchObject({ tier: 'small', priority: 'interactive' });
    expect(model.calls[0]!.model_id).toBeUndefined();

    // A class with no model behind it is refused, as an unknown model is.
    const bad = await request(app).post('/api/agents').set('Cookie', as('edit')).send(definition({ tier: 'large' })).expect(422);
    expect(bad.body.details).toEqual([expect.objectContaining({ field: 'model_id' })]);
    // Without classes (the demo, an older PS-04) there is nothing to name.
    build();
    await request(app).post('/api/agents').set('Cookie', as('edit')).send(definition({ tier: 'small' })).expect(422);
  });

  it('a failing model fails the run with its reason — never a demo answer instead', async () => {
    build({ gateway: fakeModel(() => new Error('budget of the month used up')) });
    const { execution } = await newAgent('ada@example', { model_id: 7 });
    const run = await runNow(execution.id);
    expect(run).toMatchObject({ status: 'failed', report_id: null });
    expect(run.reason).toMatch(/budget of the month/);
    expect(collectInbox(db, 'ada@example', 'view').items).toEqual([expect.objectContaining({ kind: 'failed', href: `/#run?id=${run.id}` })]);
  });

  it('runs with the person’s rights now: someone who left has their agents paused', async () => {
    const check: SessionCheck = async (link) => (link.kind === 'directory' && link.email === 'gone@example' ? { status: 'ended' } : { status: 'valid', access: 'edit' });
    build({ check });
    const { execution } = await newAgent('gone@example', { default_schedule: { kind: 'cron', cron: '0 8 * * *' } });
    const run = await runNow(execution.id, 'gone@example');
    expect(run.status).toBe('failed');
    expect((db.prepare('SELECT paused FROM executions WHERE id = ?').get(execution.id) as { paused: number }).paused).toBe(1);
  });

  it('the clock runs a due slot once, makes up a missed one once, and leaves a paused execution alone', async () => {
    const { execution } = await newAgent('ada@example', { default_schedule: { kind: 'cron', cron: '0 6 * * *' } });
    db.prepare("UPDATE executions SET schedule_since = '2026-12-01T00:00:00.000Z' WHERE id = ?").run(execution.id);
    const now = Date.parse('2026-12-07T07:00:00Z');
    await runner.tick(now);
    await runner.tick(now);
    const runs = db.prepare('SELECT scheduled_for, trigger FROM runs').all();
    expect(runs).toEqual([{ scheduled_for: '2026-12-07T06:00:00Z', trigger: 'schedule' }]);
    // The same slot from a second process is refused by the database.
    expect(queueRun(db, execution.id, 'schedule', '2026-12-07T06:00:00Z', 'schedule')).toBeNull();

    await request(app).patch(`/api/executions/${execution.id}`).set('Cookie', as('view')).send({ paused: true }).expect(200);
    await runner.tick(Date.parse('2026-12-08T07:00:00Z'));
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 1 });
  });

  it('a new schedule never makes up runs from before it was set', async () => {
    const { execution } = await newAgent();
    await request(app).patch(`/api/executions/${execution.id}`).set('Cookie', as('view')).send({ schedule: { kind: 'cron', cron: '0 6 * * *' } }).expect(200);
    await runner.tick();
    const next = (await request(app).get('/api/executions').set('Cookie', as('view')).expect(200)).body.executions[0].next_run_at;
    expect(Date.parse(next)).toBeGreaterThan(Date.now());
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
  });
});

describe('reports', () => {
  async function aReport() {
    const { execution } = await newAgent();
    const run = await runNow(execution.id);
    return run.report_id as number;
  }

  it('is private until its owner shares it; manage deletes but does not read', async () => {
    const id = await aReport();
    await request(app).get(`/api/reports/${id}`).set('Cookie', as('manage', 'boss@example')).expect(404);
    expect((await request(app).get('/api/reports').set('Cookie', as('view', 'bob@example')).expect(200)).body.total).toBe(0);

    await request(app).post(`/api/reports/${id}/share`).set('Cookie', as('view', 'bob@example')).send({ visibility: 'all' }).expect(404);
    await request(app).post(`/api/reports/${id}/share`).set('Cookie', as('view')).send({ visibility: 'people', shared_with: ['nope'] }).expect(422);
    await request(app).post(`/api/reports/${id}/share`).set('Cookie', as('view')).send({ visibility: 'people', shared_with: ['bob@example'] }).expect(200);
    await request(app).get(`/api/reports/${id}`).set('Cookie', as('view', 'bob@example')).expect(200);
    await request(app).get(`/api/reports/${id}`).set('Cookie', as('view', 'eve@example')).expect(404);
    await request(app).post(`/api/reports/${id}/share`).set('Cookie', as('view')).send({ visibility: 'all' }).expect(200);
    await request(app).get(`/api/reports/${id}`).set('Cookie', as('view', 'eve@example')).expect(200);

    await request(app).delete(`/api/reports/${id}`).set('Cookie', as('edit', 'bob@example')).expect(404);
    await request(app).delete(`/api/reports/${id}`).set('Cookie', as('manage', 'boss@example')).expect(200);
    await request(app).get(`/api/reports/${id}`).set('Cookie', as('view')).expect(404);
  });

  it("an admin's change waits for the owner before it runs with the owner's rights", async () => {
    const { agent, execution } = await newAgent('ada@example');
    await request(app).put(`/api/agents/${agent.id}`).set('Cookie', as('manage', 'boss@example')).send(definition({ goal: 'Lies das Postfach.' })).expect(200);
    const mine = async () => ((await request(app).get('/api/executions').set('Cookie', as('edit'))).body.executions as { id: number }[]).find((e) => e.id === execution.id);
    expect(await mine()).toMatchObject({ version: 1, newer_version: 2 });
    await request(app).patch(`/api/executions/${execution.id}`).set('Cookie', as('edit')).send({ adopt_version: true }).expect(200);
    expect(await mine()).toMatchObject({ version: 2, newer_version: null });
  });

  it('shows what changed since the previous report of the series, and finds by words', async () => {
    let turn = 0;
    build({ gateway: fakeModel(() => ({ text: turn++ === 0 ? 'Offen: 3\nLager: ok' : 'Offen: 5\nLager: ok' })) });
    const { execution } = await newAgent('ada@example', { model_id: 7 });
    await runNow(execution.id);
    const second = await runNow(execution.id);
    const res = (await request(app).get(`/api/reports/${second.report_id}`).set('Cookie', as('view')).expect(200)).body;
    expect(res.previous.changes).toEqual({ added: ['Offen: 5'], removed: ['Offen: 3'] });
    // Sharing this one does not share the one before it, whose lines "removed" would show.
    await request(app).post(`/api/reports/${second.report_id}/share`).set('Cookie', as('view')).send({ visibility: 'people', shared_with: ['bob@example'] }).expect(200);
    const bobs = () => request(app).get(`/api/reports/${second.report_id}`).set('Cookie', as('view', 'bob@example')).expect(200);
    expect((await bobs()).body.previous).toBeNull();
    await request(app).post(`/api/reports/${res.previous.id}/share`).set('Cookie', as('view')).send({ visibility: 'people', shared_with: ['bob@example'] }).expect(200);
    expect((await bobs()).body.previous.changes.removed).toEqual(['Offen: 3']);
    expect((await request(app).get('/api/reports?q=Offen%3A%205').set('Cookie', as('view')).expect(200)).body.total).toBe(1);
    expect((await request(app).get('/api/reports?q=%25').set('Cookie', as('view')).expect(200)).body.total).toBe(0);
    expect((await request(app).get('/api/reports/latest').set('Cookie', as('view')).expect(200)).body.report.id).toBe(second.report_id);
  });

  it('retention blanks what runs said and drops reports nobody kept; who, when and cost stay', async () => {
    const kept = await aReport();
    const dropped = await aReport();
    await request(app).post(`/api/reports/${kept}/keep`).set('Cookie', as('view')).send({ kept: true }).expect(200);
    const result = purgeOldRuns(db, 30, Date.now() + 31 * 86_400_000);
    expect(result).toEqual({ steps: 2, reports: 1 });
    await request(app).get(`/api/reports/${kept}`).set('Cookie', as('view')).expect(200);
    await request(app).get(`/api/reports/${dropped}`).set('Cookie', as('view')).expect(404);
    const steps = db.prepare('SELECT input, output, prompt_tokens FROM run_steps').all() as { input: null; output: null; prompt_tokens: number }[];
    expect(steps.every((s) => s.input === null && s.output === null && s.prompt_tokens > 0)).toBe(true);
  });
});

describe('the runner', () => {
  /** A model that answers only when told to, by the goal it was asked. */
  function held() {
    const waiting = new Map<string, () => void>();
    const gateway: ModelGateway = {
      ...fakeModel(() => ({})),
      chat: (input) =>
        new Promise((resolve) => {
          const goal = input.messages.find((m) => m.role === 'user')!.content;
          waiting.set(goal, () => resolve({ id: 1, model_id: 7, provider: 'mock', model: 'm', text: 'Fertig', tool_calls: [], stop_reason: 'end', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 }));
        }),
    };
    return { gateway, waiting };
  }
  const start = async (executionId: number) => (await request(app).post(`/api/executions/${executionId}/run`).set('Cookie', as('view')).send({}).expect(202)).body.run.id as number;
  const status = async (id: number) => (await request(app).get(`/api/runs/${id}`).set('Cookie', as('view')).expect(200)).body.run.status as string;
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('starts a run while another is still going', async () => {
    const { gateway, waiting } = held();
    build({ gateway });
    const slow = await newAgent('ada@example', { model_id: 7, goal: 'Langsam' });
    const quick = await newAgent('ada@example', { model_id: 7, goal: 'Schnell' });
    const first = await start(slow.execution.id);
    await until(() => waiting.has('Langsam'));
    const second = await start(quick.execution.id);
    await until(() => waiting.has('Schnell'));
    waiting.get('Schnell')!();
    await until(async () => (await status(second)) === 'succeeded');
    expect([await status(first), await status(second)]).toEqual(['running', 'succeeded']);
    waiting.get('Langsam')!();
    await runner.drain();
    expect(await status(first)).toBe('succeeded');
  });

  it('ends what a restart interrupted, and makes up once for what nobody watches', async () => {
    build({ gateway: fakeModel(() => ({ text: 'Fertig' })) });
    const { execution } = await newAgent('ada@example', { model_id: 7 });
    const left = (trigger: 'manual' | 'schedule', slot: string | null) => {
      const run = queueRun(db, execution.id, trigger, slot, 'x')!;
      addEvent(db, run.id, 'running', 'runner');
      return run.id;
    };
    const manual = left('manual', null);
    const scheduled = left('schedule', '2026-12-08T08:00:00Z');
    const proposing = left('schedule', '2026-12-09T08:00:00Z');
    createProposal(db, { runId: proposing, person: 'ada@example', action: 'm365.mail_draft', title: 'Entwurf', arguments: {} });

    await runner.recover();
    const all = () => (db.prepare('SELECT id, trigger, (SELECT type FROM run_events e WHERE e.run_id = runs.id ORDER BY e.id DESC LIMIT 1) AS status FROM runs ORDER BY id').all() as { id: number; trigger: string; status: string }[]);
    expect(all()).toEqual([
      { id: manual, trigger: 'manual', status: 'failed' },
      { id: scheduled, trigger: 'schedule', status: 'failed' },
      { id: proposing, trigger: 'schedule', status: 'failed' },
      { id: proposing + 1, trigger: 'schedule', status: 'queued' },
    ]);
    expect((await request(app).get(`/api/runs/${manual}`).set('Cookie', as('view'))).body.run.reason).toBe('Interrupted by a restart');

    // The repeat is interrupted as well: it ends there.
    addEvent(db, proposing + 1, 'running', 'runner');
    await runner.recover();
    expect(all()).toHaveLength(4);
    expect(all().at(-1)!.status).toBe('failed');
  });

  it('says of every call whether it handles personal data, and that PS-04 keeps no copy', async () => {
    const gateway = fakeModel(() => ({ text: 'Fertig' }));
    build({ gateway });
    await runNow((await newAgent('ada@example', { model_id: 7 })).execution.id);
    expect(gateway.calls[0]).toMatchObject({ personal_data: false, keep_content: false });
    // Whatever is not the open web: modules, connectors, and a browser someone signed in with.
    expect(['web.search', 'crm-lite.find', 'm365.mail_search', 'browser.open'].map((n) => handlesPersonalData([n]))).toEqual([false, true, true, true]);
  });
});

describe('shell', () => {
  it('a valid summary that names only reports shared with everyone', async () => {
    seed(db);
    const { execution } = await newAgent();
    await runNow(execution.id);
    const summary = moduleSummary(db);
    expect(validateSummary(summary)).toEqual([]);
    expect(summary.tiles.find((t) => t.key === 'succeeded_runs')?.value).toBe('1');
    expect(summary.lists[0]!.items).toEqual([]);
    const res = await request(app).get('/api/models').set('Cookie', as('view')).expect(200);
    expect(res.body).toEqual({ models: [expect.objectContaining({ id: 0, demo: true })], tiers: [], demo: true });
  });
});
