import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceError, type GatewayAction, type ModelChatInput } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createRunner, type Runner, type ToolHost } from '../server/runs.js';
import { createExternal, type GatewayApi } from '../server/external.js';
import { BrowserGone, PauseRun, type BrowserPause } from '../server/pauses.js';
import type { Connectors } from '../server/connectors.js';
import type { ModelGateway } from '../server/ai.js';
import { collectInbox } from '../server/inbox-rules.js';

/**
 * A run nobody answers pauses (server/pauses.ts, docs/AI-AGENTS-BROWSER.md
 * § 4b): not failed, its browser kept, its place given up; it goes on where
 * it stopped when its person resumes it, and starts again when the browser
 * is gone by then.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

describe('the browser host', () => {
  const ACTION = {
    connector_id: 4, connector: 'Browser', kind: 'browser', template: null, version: 1, action: 'browser.open', name: 'open',
    title: 'Öffnen', description: 'Open a page', input_schema: { type: 'object' }, access: 'read', personal_data: true, auth_mode: 'none', ready: true,
  } as unknown as GatewayAction;
  const RUN = { person: 'eva@acme.test', executionId: 1, runId: 9, companyData: false, agentId: 3 };
  function api(answers: (() => unknown)[]): GatewayApi {
    return {
      async gatewayCatalogue() {
        return { actions: [ACTION] };
      },
      async callAction() {
        return { result: { status: 'waiting', wait: 7, reason: 'login', text: 'Sign-in at portal.example.at', session: 5 }, text: '', bytes: 0, version: 1, cost_microcents: 0 };
      },
      async browserWait() {
        const next = answers.shift();
        if (!next) return { result: { status: 'waiting', wait: 7, reason: 'login', text: 'Sign-in at portal.example.at' } };
        return next();
      },
    } as unknown as GatewayApi;
  }

  it('pauses the run when nobody answers in time, instead of going on without', async () => {
    let clock = 0;
    const host = createExternal(api([]), { browserWaitMs: 60_000, now: () => (clock += 30_000) });
    await host.tools(RUN, ['browser.open']);
    const paused = await host.call(RUN, 'browser.open', { url: 'https://portal.example.at/' }).catch((e: unknown) => e);
    expect(paused).toBeInstanceOf(PauseRun);
    expect((paused as PauseRun).pause).toEqual({ wait: 7, session: 5, text: 'Sign-in at portal.example.at' });
  });

  it('goes on with the answer, or says the browser is gone', async () => {
    const told: number[] = [];
    const pause: BrowserPause = { wait: 7, session: 5, text: 'Sign-in' };
    const done = createExternal(api([() => ({ result: { status: 'done', text: 'Kontostand: 12 €' } })]), { onBrowserWait: (_r, w) => told.push(w.wait) });
    await done.tools(RUN, ['browser.open']);
    expect(await done.resume(RUN, 'browser.open', pause)).toEqual({ output: 'Kontostand: 12 €' });
    // Told when the wait began; a resume does not tell them again.
    expect(told).toEqual([]);

    const ended = createExternal(api([() => ({ result: { status: 'declined', text: 'The browser session has ended', ended: true } })]));
    await ended.tools(RUN, ['browser.open']);
    await expect(ended.resume(RUN, 'browser.open', pause)).rejects.toBeInstanceOf(BrowserGone);

    const forgotten = createExternal(api([() => Promise.reject(new ServiceError(404, 'No such wait', {}))]));
    await forgotten.tools(RUN, ['browser.open']);
    await expect(forgotten.resume(RUN, 'browser.open', pause)).rejects.toBeInstanceOf(BrowserGone);
  });
});

describe('a paused run', () => {
  let db: Database.Database;
  let app: Express;
  let runner: Runner;
  let seen: ModelChatInput[];
  let answer: 'later' | 'gone' | 'page';
  let finished: number[];

  /** First call waits and nobody comes; resuming gets `answer`. */
  const host: ToolHost = {
    async tools() {
      return [{ name: 'browser.open', description: 'Open a page', input_schema: { type: 'object' } }];
    },
    async call() {
      throw new PauseRun({ wait: 1, session: 5, text: 'Sign-in at portal.example.at' });
    },
    async resume() {
      if (answer === 'gone') throw new BrowserGone('closed');
      if (answer === 'later') throw new PauseRun({ wait: 1, session: 5, text: 'Sign-in at portal.example.at' });
      return { output: 'Kontostand: 1.234,00 €' };
    },
    async finish(run) {
      finished.push(run.runId);
    },
  };
  const connectors: Connectors = {
    ...host,
    async catalogue() {
      return { actions: [{ name: 'browser.open', module: 'connector:4', module_label: 'Browser', title: 'Öffnen', description: 'Open a page' }], problems: [] };
    },
    links: [],
    refresh() {},
    async forget() {},
  };
  const gateway: ModelGateway = {
    real: true,
    async models() {
      return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
    },
    async chat(input) {
      seen.push(input);
      const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
      if (!input.messages.some((m) => m.role === 'tool')) return { ...base, text: '', tool_calls: [{ id: 'c1', name: 'browser__open', arguments: { url: 'https://portal.example.at/' } }], stop_reason: 'tool_calls' };
      return { ...base, text: `Bericht: ${input.messages.filter((m) => m.role === 'tool').at(-1)!.content}`, tool_calls: [], stop_reason: 'end' };
    },
  };
  const as = (who = 'eva@acme.test') => `${COOKIE_NAME}=${openSessions(db, auth).create(who, 'edit')}`;

  beforeEach(() => {
    db = openDb(':memory:');
    seen = [];
    finished = [];
    answer = 'page';
    runner = createRunner({ db, gateway, tools: host, maxParallel: 1 });
    app = createApp({ db, auth, gateway, runner, connectors, tools: host });
  });

  async function pausedRun(): Promise<{ run: number; execution: number }> {
    const created = await request(app)
      .post('/api/agents')
      .set('Cookie', as())
      .send({ title: 'Kontostand', goal: 'Lies den Kontostand.', instructions: '', model_id: 7, tools: ['browser.open'], run_budget_cents: null, default_schedule: { kind: 'manual' } })
      .expect(201);
    const run = (await request(app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', as()).send({}).expect(202)).body.run.id as number;
    await runner.drain();
    return { run, execution: created.body.execution.id };
  }
  const detail = async (id: number) => (await request(app).get(`/api/runs/${id}`).set('Cookie', as()).expect(200)).body.run;

  it('keeps its browser and its place in the conversation, and goes on where it stopped', async () => {
    const { run, execution } = await pausedRun();
    const paused = await detail(run);
    expect(paused.status).toBe('paused');
    expect(paused.finished_at).toBeNull();
    // Its browser stays open: that is what it goes on in.
    expect(finished).toEqual([]);
    // It waits in its person's inbox, not anyone else's.
    expect(collectInbox(db, 'eva@acme.test', 'edit').items).toEqual([expect.objectContaining({ kind: 'paused', href: `/#run?id=${run}` })]);
    expect(collectInbox(db, 'max@acme.test', 'edit').items).toEqual([]);
    // Its place is free: another run of the person starts meanwhile (maxParallel 1).
    const other = (await request(app).post(`/api/executions/${execution}/run`).set('Cookie', as()).send({}).expect(202)).body.run.id;
    await runner.drain();
    expect((await detail(other)).status).toBe('paused');

    // Only its person resumes it, and only while it is paused.
    expect((await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as('max@acme.test'))).status).toBe(404);
    await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as()).expect(200);
    await runner.drain();
    const done = await detail(run);
    expect(done.status).toBe('succeeded');
    expect(done.report_id).not.toBeNull();
    // One model turn before the pause, one after — the conversation was not started again.
    expect(done.steps.map((s: { kind: string }) => s.kind)).toEqual(['model', 'tool', 'model']);
    expect(done.steps[1].output).toMatch(/Kontostand: 1\.234,00 €/);
    expect(seen.at(-1)!.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(finished).toContain(run);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_pauses WHERE run_id = ?').get(run)).toEqual({ n: 1 - 1 });
    expect((await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as())).status).toBe(409);
  });

  it('pauses again when still nobody answers', async () => {
    const { run } = await pausedRun();
    answer = 'later';
    await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as()).expect(200);
    await runner.drain();
    expect((await detail(run)).status).toBe('paused');
    answer = 'page';
    await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as()).expect(200);
    await runner.drain();
    expect((await detail(run)).status).toBe('succeeded');
  });

  it('starts again when the browser is gone by the time it is resumed', async () => {
    const { run } = await pausedRun();
    answer = 'gone';
    await request(app).post(`/api/runs/${run}/resume`).set('Cookie', as()).expect(200);
    await runner.drain();
    const ended = await detail(run);
    expect(ended.status).toBe('failed');
    expect(ended.reason).toMatch(/browser had already closed .* started again as run \d+/);
    const again = Number(/run (\d+)/.exec(ended.reason)![1]);
    expect(again).toBeGreaterThan(run);
  });

  it('goes on by itself when its person gives the browser back', async () => {
    const screens = {
      async giveBack(id: number) {
        return { session: { id, ref: `4:mod-18:run-${id}`, state: 'working' } };
      },
    };
    app = createApp({ db, auth, gateway, runner, connectors, tools: host, screens: screens as never });
    const { run } = await pausedRun();
    // The session id is the run's here; PS-13 names the run in the ref.
    await request(app).post(`/api/screens/${run}/give-back`).set('Cookie', as()).send({}).expect(200);
    await runner.drain();
    expect((await detail(run)).status).toBe('succeeded');
  });

  it('can be cancelled by its person, which closes its browser', async () => {
    const { run } = await pausedRun();
    await request(app).post(`/api/runs/${run}/cancel`).set('Cookie', as()).expect(200);
    expect((await detail(run)).status).toBe('cancelled');
    expect(finished).toEqual([run]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_pauses').get()).toEqual({ n: 0 });
  });

  it('keeps every run event when a database from before paused runs opens', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'mod18-')), 'old.db');
    const fresh = openDb(path);
    const t = '2026-12-01T08:00:00Z';
    fresh.prepare("INSERT INTO agents (owner, definition, created_at, updated_at) VALUES ('ada@example', '{}', ?, ?)").run(t, t);
    fresh.prepare("INSERT INTO executions (agent_id, person, version, schedule, schedule_since, created_at) VALUES (1, 'ada@example', 1, '{\"kind\":\"manual\"}', ?, ?)").run(t, t);
    fresh.prepare("INSERT INTO runs (execution_id, agent_id, version, person, trigger, created_at) VALUES (1, 1, 1, 'ada@example', 'manual', ?)").run(t);
    fresh.prepare("INSERT INTO run_events (run_id, type, actor, at) VALUES (1, 'queued', 'ada@example', ?)").run(t);
    fresh.close();
    const raw = new Database(path);
    const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'run_events'").get() as { sql: string }).sql;
    raw.pragma('foreign_keys = OFF');
    raw.exec(sql.replace('CREATE TABLE run_events', 'CREATE TABLE run_events_old').replace("'running', 'paused',", "'running',"));
    raw.exec('INSERT INTO run_events_old SELECT * FROM run_events; DROP TABLE run_events; ALTER TABLE run_events_old RENAME TO run_events;');
    expect((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'run_events'").get() as { sql: string }).sql).not.toMatch(/'paused'/);
    raw.close();

    const upgraded = openDb(path);
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM run_events').get()).toEqual({ n: 1 });
    upgraded.prepare("INSERT INTO run_events (run_id, type, actor, at) VALUES (1, 'paused', 'runner', ?)").run(t);
    // Still append-only after the rebuild.
    expect(() => upgraded.prepare('UPDATE run_events SET type = ?').run('failed')).toThrow();
    expect(() => upgraded.prepare('DELETE FROM run_events').run()).toThrow();
    expect(upgraded.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});
