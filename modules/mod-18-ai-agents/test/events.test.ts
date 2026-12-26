import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelChatInput, WorkflowSubscription } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createRunner, type Runner, type ToolHost } from '../server/runs.js';
import type { Connectors } from '../server/connectors.js';
import { EVENT_RUNS_PER_DAY, PERSON_LEFT, syncSubscriptions, type Subscriber } from '../server/events.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * Agents started by an event (server/events.ts): only a delivery signed with
 * the type's own secret starts anything, each event runs once, a busy module
 * cannot run an agent without end, and the run gets a pointer to the record —
 * never its content.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const TYPE = 'audit.mod-12-support-tickets.ticket.created';
const CALLBACK = 'http://mod-18:3018/hooks/ps-02';

let db: Database.Database;
let app: Express;
let runner: Runner;
let seen: ModelChatInput[];

const tools: ToolHost = {
  async tools() {
    return [{ name: 'support-tickets.find', description: 'Find tickets', input_schema: { type: 'object' } }];
  },
  async call() {
    return { output: '[]', costMicrocents: 0 };
  },
};
const connectors: Connectors = {
  ...tools,
  async catalogue() {
    return { actions: [{ name: 'support-tickets.find', module: 'support-tickets', module_label: 'Support', title: 'Tickets finden', description: 'Find tickets' }], problems: [] };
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
    return { id: 1, model_id: 7, provider: 'mock', model: 'm', text: 'Gelesen.', tool_calls: [], stop_reason: 'end', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
  },
};

/** A PS-02 stand-in that keeps subscriptions like the real one. */
function fakeWorkflow(): Subscriber & { subs: (WorkflowSubscription & { secret: string })[] } {
  const subs: (WorkflowSubscription & { secret: string })[] = [];
  let next = 1;
  return {
    subs,
    async subscriptions() {
      return { subscriptions: subs.map(({ secret: _s, ...rest }) => rest) };
    },
    async subscribe(input) {
      const found = subs.find((s) => s.event_type === input.event_type && s.url === input.url);
      if (found) found.secret = input.secret;
      const sub = found ?? { id: next++, event_type: input.event_type, url: input.url, active: true, owner: 'mod-18-ai-agents', created_at: 'now', secret: input.secret };
      if (!found) subs.push(sub);
      return { subscription: sub };
    },
    async unsubscribe(id) {
      subs.splice(
        subs.findIndex((s) => s.id === id),
        1,
      );
      return { ok: true };
    },
  };
}

const as = (actor = 'ada@example') => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, 'edit')}`;

function build(events = true) {
  runner = createRunner({ db, gateway, tools });
  app = createApp({ db, auth, gateway, runner, connectors, events });
}

beforeEach(() => {
  db = openDb(':memory:');
  seen = [];
  build();
});

const onTicket = { kind: 'event', module: 'support-tickets', action: 'ticket.created' };

async function waitingAgent(over: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/agents')
    .set('Cookie', as())
    .send({ title: 'Neue Tickets', goal: 'Fasse jedes neue Ticket zusammen.', instructions: '', model_id: 7, tools: ['support-tickets.find'], run_budget_cents: null, default_schedule: onTicket, ...over });
  return res;
}

function deliver(secret: string, ref: string, resource = 'ticket:42') {
  const body = JSON.stringify({ event_type: TYPE, payload: { resource, at: '2026-12-08T08:00:00Z', ref } });
  return request(app).post('/hooks/ps-02').set('Content-Type', 'application/json').set('X-Signature', createHmac('sha256', secret).update(`subscription.${body}`).digest('hex')).send(body);
}

it('answers a body that is no object like any other unsigned one', async () => {
  for (const body of ['null', '5', '[]', '"x"']) await request(app).post('/hooks/ps-02').set('Content-Type', 'application/json').send(body).expect(401);
});

describe('a person who left', () => {
  const left = (secret: string, email = 'Eva@Firma.at') => {
    const body = JSON.stringify({ event_type: PERSON_LEFT, payload: { org_slug: 'acme', email, reason: 'disabled', at: '2026-12-08T10:00:00Z' } });
    return request(app).post('/hooks/ps-02').set('Content-Type', 'application/json').set('X-Signature', createHmac('sha256', secret).update(`subscription.${body}`).digest('hex')).send(body);
  };

  it('loses the browser sign-ins remembered for them, on a signed delivery only', async () => {
    const forgotten: string[] = [];
    let down = false;
    const connectorApi = {
      async forgetAllBrowserSignIns(person: string) {
        if (down) throw new Error('PS-05 is down');
        forgotten.push(person);
        return { deleted: 2 };
      },
    };
    app = createApp({ db, auth, gateway, runner, connectors, events: true, connectorApi: connectorApi as never });
    const ps02 = fakeWorkflow();
    // Heard even when no agent waits for any event.
    expect(await syncSubscriptions(db, ps02, CALLBACK, [PERSON_LEFT])).toEqual({ added: 1, removed: 0 });
    expect(await syncSubscriptions(db, ps02, CALLBACK, [PERSON_LEFT])).toEqual({ added: 0, removed: 0 });
    const secret = ps02.subs.find((x) => x.event_type === PERSON_LEFT)!.secret;

    expect((await left('f'.repeat(64))).status).toBe(401);
    expect(forgotten).toEqual([]);
    // PS-05 down: 502, so PS-02 delivers again later rather than dropping it.
    down = true;
    expect((await left(secret)).status).toBe(502);
    down = false;
    expect((await left(secret).expect(200)).body).toEqual({ forgotten: 2 });
    expect(forgotten).toEqual(['eva@firma.at']);
  });
});

describe('agents started by an event', () => {
  it('subscribe at PS-02 for what executions wait for, and only that', async () => {
    expect((await waitingAgent()).status).toBe(201);
    const ps02 = fakeWorkflow();
    expect(await syncSubscriptions(db, ps02, CALLBACK)).toEqual({ added: 1, removed: 0 });
    expect(ps02.subs).toEqual([expect.objectContaining({ event_type: TYPE, url: CALLBACK })]);
    expect(ps02.subs[0]!.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await syncSubscriptions(db, ps02, CALLBACK)).toEqual({ added: 0, removed: 0 });

    // PS-02 lost it (a restored database): subscribed again, with the same secret.
    const secret = ps02.subs[0]!.secret;
    ps02.subs.length = 0;
    expect(await syncSubscriptions(db, ps02, CALLBACK)).toEqual({ added: 1, removed: 0 });
    expect(ps02.subs[0]!.secret).toBe(secret);

    db.prepare('UPDATE executions SET paused = 1').run();
    expect(await syncSubscriptions(db, ps02, CALLBACK)).toEqual({ added: 0, removed: 1 });
    expect(ps02.subs).toEqual([]);
  });

  it('leave no run without its cause, and are started when the event comes again', async () => {
    await waitingAgent();
    const ps02 = fakeWorkflow();
    await syncSubscriptions(db, ps02, CALLBACK);
    const secret = ps02.subs[0]!.secret;
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON run_causes BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect((await deliver(secret, 'ps-07:9')).status).toBe(500);
    expect(db.prepare('SELECT COUNT(*) FROM runs').pluck().get()).toBe(0);
    db.exec('DROP TRIGGER broken');
    expect((await deliver(secret, 'ps-07:9')).body).toMatchObject({ queued: 1 });
  });

  it('run once per event, with a pointer to the record, for a signed delivery only', async () => {
    await waitingAgent();
    const ps02 = fakeWorkflow();
    await syncSubscriptions(db, ps02, CALLBACK);
    const secret = ps02.subs[0]!.secret;

    expect((await deliver('f'.repeat(64), 'ps-07:9')).status).toBe(401);
    const first = await deliver(secret, 'ps-07:9');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ queued: 1, limited: 0 });
    expect((await deliver(secret, 'ps-07:9')).body).toEqual({ queued: 0, limited: 0 });

    await runner.drain();
    const runs = (await request(app).get('/api/runs').set('Cookie', as()).expect(200)).body.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'event', status: 'succeeded' });
    const run = (await request(app).get(`/api/runs/${runs[0].id}`).set('Cookie', as()).expect(200)).body.run;
    expect(run.cause).toEqual({ module: 'support-tickets', action: 'ticket.created', resource: 'ticket:42', at: '2026-12-08T08:00:00Z' });
    const goal = seen[0]!.messages.find((m) => m.role === 'user')!.content as string;
    expect(goal).toMatch(/started by an event: Support: Ticket eingegangen — record "ticket:42"/);
    // Someone else's run stays theirs.
    expect((await request(app).get(`/api/runs/${runs[0].id}`).set('Cookie', as('max@example'))).status).toBe(404);
  });

  it(`stop after ${EVENT_RUNS_PER_DAY} runs a day and say so once`, async () => {
    await waitingAgent();
    const ps02 = fakeWorkflow();
    await syncSubscriptions(db, ps02, CALLBACK);
    const secret = ps02.subs[0]!.secret;
    for (let i = 1; i <= EVENT_RUNS_PER_DAY; i++) expect((await deliver(secret, `ps-07:${i}`)).body.queued).toBe(1);
    expect((await deliver(secret, 'ps-07:100')).body).toEqual({ queued: 0, limited: 1 });
    expect((await deliver(secret, 'ps-07:101')).body).toEqual({ queued: 0, limited: 1 });
    const notices = db.prepare("SELECT id FROM runs WHERE scheduled_for LIKE 'event-limit:%'").all();
    expect(notices).toHaveLength(1);
  });

  it('need PS-02, and an action of the module the event comes from', async () => {
    const res = await waitingAgent({ tools: [] });
    expect(res.status).toBe(422);
    expect(res.body.details).toEqual([expect.objectContaining({ field: 'default_schedule.module' })]);
    expect((await waitingAgent({ default_schedule: { kind: 'event', module: 'support-tickets', action: 'ticket.deleted' } })).status).toBe(422);
    expect((await request(app).get('/api/events').set('Cookie', as())).body.available).toBe(true);

    build(false);
    const off = await waitingAgent();
    expect(off.status).toBe(422);
    expect(off.body.details[0].message).toMatch(/PS-02/);
    expect((await request(app).get('/api/events').set('Cookie', as())).body).toEqual({ available: false, sources: [] });
  });

  it('keep every run when a database from before event triggers opens', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'mod18-')), 'old.db');
    const fresh = openDb(path);
    const t = '2026-12-01T08:00:00Z';
    fresh.prepare("INSERT INTO agents (owner, definition, created_at, updated_at) VALUES ('ada@example', '{}', ?, ?)").run(t, t);
    fresh.prepare("INSERT INTO executions (agent_id, person, version, schedule, schedule_since, created_at) VALUES (1, 'ada@example', 1, '{\"kind\":\"manual\"}', ?, ?)").run(t, t);
    fresh.prepare("INSERT INTO runs (execution_id, agent_id, version, person, trigger, created_at) VALUES (1, 1, 1, 'ada@example', 'manual', ?)").run(t);
    fresh.prepare("INSERT INTO run_events (run_id, type, actor, at) VALUES (1, 'queued', 'ada@example', ?)").run(t);
    fresh.close();
    // Put the old CHECK back, the way a database of the previous release has it.
    const raw = new Database(path);
    const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }).sql;
    raw.pragma('foreign_keys = OFF');
    raw.exec(sql.replace('CREATE TABLE runs', 'CREATE TABLE runs_old').replace(", 'event')", ')'));
    raw.exec('INSERT INTO runs_old SELECT * FROM runs; DROP TABLE runs; ALTER TABLE runs_old RENAME TO runs;');
    expect((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }).sql).not.toMatch(/'event'/);
    raw.close();

    const upgraded = openDb(path);
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM run_events').get()).toEqual({ n: 1 });
    upgraded.prepare("INSERT INTO runs (execution_id, agent_id, version, person, trigger, created_at) VALUES (1, 1, 1, 'ada@example', 'event', ?)").run(t);
    expect(() => upgraded.prepare('UPDATE run_events SET type = ?').run('failed')).toThrow();
    expect(upgraded.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});
