import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import type { FetchLike } from '../server/webhooks.js';
import { MAX_ATTEMPTS } from '../server/retry.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};

let app: Express;
let db: Database.Database;
let clock: number;
let fetchOutcome: 'ok' | 'fail';

const mockFetch: FetchLike = async () => (fetchOutcome === 'ok' ? { ok: true, status: 200 } : { ok: false, status: 500 });

async function adminToken(): Promise<string> {
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' });
  return res.body.token as string;
}

function as(token: string) {
  return { Authorization: `Bearer ${token}` };
}

beforeEach(() => {
  db = openDb(':memory:');
  clock = Date.parse('2026-07-01T00:00:00Z');
  fetchOutcome = 'ok';
  app = createApp({ db, auth, now: () => clock, fetchImpl: mockFetch });
});

const SIMPLE = {
  initial: 'a',
  steps: ['a', 'b', 'c'],
  transitions: { a: ['b'], b: ['c'] },
  terminal: ['c'],
};

describe('auth & health', () => {
  it('health is public, protected routes need auth', async () => {
    expect((await request(app).get('/api/health')).body).toEqual({ ok: true });
    expect((await request(app).get('/api/workflows')).status).toBe(401);
    expect((await request(app).post('/api/login').send({ username: 'admin', password: 'nope' })).status).toBe(401);
  });
});

describe('workflows & idempotent run', () => {
  it('creates a workflow and dedupes runs by idempotency key', async () => {
    const token = await adminToken();
    await request(app)
      .post('/api/workflows')
      .set(as(token))
      .send({ key: 'idem', name: 'Idem', definition: SIMPLE })
      .expect(201);

    const first = await request(app)
      .post('/api/workflows/idem/run')
      .set(as(token))
      .send({ idempotency_key: 'k1', input: { a: 1 } });
    expect(first.status).toBe(201);
    const id = first.body.instance.id;

    const replay = await request(app)
      .post('/api/workflows/idem/run')
      .set(as(token))
      .send({ idempotency_key: 'k1', input: { a: 1 } });
    expect(replay.status).toBe(200);
    expect(replay.body.instance.id).toBe(id);

    const conflict = await request(app)
      .post('/api/workflows/idem/run')
      .set(as(token))
      .send({ idempotency_key: 'k1', input: { a: 2 } });
    expect(conflict.status).toBe(409);
  });
});

describe('instances that would never end', () => {
  it('refuses a definition with a dead end, and takes one whose dead end nothing leads to', async () => {
    const token = await adminToken();
    const create = (key: string, definition: object) => request(app).post('/api/workflows').set(as(token)).send({ key, name: key, definition });
    const dead = await create('dead-end', { ...SIMPLE, transitions: { a: ['b'] } });
    expect(dead.status).toBe(422);
    expect(dead.body.details[0].message).toMatch(/"a"/);
    // Only one of two ways ends, and a loop is no end.
    expect((await create('one-way', { initial: 'a', steps: ['a', 'b', 'c'], transitions: { a: ['b', 'c'] }, terminal: ['c'] })).status).toBe(422);
    expect((await create('loop', { initial: 'a', steps: ['a', 'b', 'c'], transitions: { a: ['b'], b: ['a'] }, terminal: ['c'] })).status).toBe(422);
    expect((await create('unused', { ...SIMPLE, steps: ['a', 'b', 'c', 'later'] })).status).toBe(201);
    expect((await create('back', { ...SIMPLE, transitions: { a: ['b'], b: ['a', 'c'] } })).status).toBe(201);
  });

  it('ends a running one for good, with the reason and the person', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'stuck', name: 'Stuck', definition: SIMPLE }).expect(201);
    const { id } = (await request(app).post('/api/workflows/stuck/run').set(as(token)).send({ input: {} }).expect(201)).body.instance;
    const cancel = (body: object) => request(app).post(`/api/instances/${id}/cancel`).set(as(token)).send(body);
    expect((await cancel({ reason: 'left over' })).status).toBe(422);
    const ended = await cancel({ reason: 'The order was withdrawn', by: 'Anna Berger' }).expect(200);
    expect(ended.body.instance.status).toBe('failed');
    expect(JSON.stringify(ended.body.instance.events)).toContain('Anna Berger');
    expect((await cancel({ reason: 'again', by: 'Anna Berger' })).status).toBe(409);
    expect((await request(app).post(`/api/instances/${id}/advance`).set(as(token)).send({ to_step: 'b' })).status).toBe(409);
  });
});

describe('append-only instances & transitions', () => {
  it('folds current step and rejects illegal transitions', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'flow', name: 'Flow', definition: SIMPLE });
    const run = await request(app).post('/api/workflows/flow/run').set(as(token)).send({});
    const id = run.body.instance.id;
    expect(run.body.instance.current_step).toBe('a');
    expect(run.body.instance.status).toBe('running');

    // a → c is illegal.
    const illegal = await request(app).post(`/api/instances/${id}/advance`).set(as(token)).send({ to_step: 'c' });
    expect(illegal.status).toBe(422);

    // a → b → c is legal; the event stream only grows.
    await request(app).post(`/api/instances/${id}/advance`).set(as(token)).send({ to_step: 'b' }).expect(200);
    const afterB = await request(app).get(`/api/instances/${id}`).set(as(token));
    expect(afterB.body.instance.current_step).toBe('b');

    await request(app).post(`/api/instances/${id}/advance`).set(as(token)).send({ to_step: 'c' }).expect(200);
    const done = await request(app).get(`/api/instances/${id}`).set(as(token));
    expect(done.body.instance.status).toBe('completed');
    // created, entered a, completed a, entered b, completed b, entered c, completed
    expect(done.body.instance.events.length).toBe(7);
    // advancing a terminal instance conflicts
    expect((await request(app).post(`/api/instances/${id}/advance`).set(as(token)).send({ to_step: 'b' })).status).toBe(409);
  });
});

describe('event ingestion & inbound hooks', () => {
  it('requires the service token and matches event triggers', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'esc', name: 'Esc', definition: SIMPLE });
    await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'esc', type: 'event', config: { event: 'thing.happened' } })
      .expect(201);

    expect((await request(app).post('/api/events').send({ type: 'thing.happened' })).status).toBe(401);
    expect(
      (await request(app).post('/api/events').set('X-Service-Token', 'wrong').send({ type: 'thing.happened' })).status,
    ).toBe(401);

    const ok = await request(app)
      .post('/api/events')
      .set('X-Service-Token', 'test-service')
      .send({ type: 'thing.happened', payload: { n: 1 } });
    expect(ok.status).toBe(200);
    expect(ok.body.matched).toBe(1);

    // The machine token is no hook secret: it does not open the hook receiver.
    expect((await request(app).post('/api/hooks/wrong').send({ type: 'x' })).status).toBe(404);
    expect((await request(app).post('/api/hooks/test-service').send({ type: 'thing.happened' })).status).toBe(404);
  });
});

describe('scheduler tick (no backfill)', () => {
  it('fires a due schedule once and never backfills missed intervals', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'sched', name: 'Sched', definition: SIMPLE });
    await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'sched', type: 'schedule', config: { interval_seconds: 3600 } });

    const tick = async () => (await request(app).post('/api/tick').set(as(token))).body.scheduled as number;
    const count = async () => (await request(app).get('/api/instances?workflow=sched').set(as(token))).body.instances.length;

    expect(await tick()).toBe(1); // first tick fires
    expect(await tick()).toBe(0); // same clock, not due
    clock += 100 * 1000; // 100s later, still not due
    expect(await tick()).toBe(0);
    clock += 4 * 3600 * 1000; // jump 4 hours (skipping 3 intervals)
    expect(await tick()).toBe(1); // fires exactly once, no backfill
    expect(await count()).toBe(2);
  });
});

describe('webhook delivery: backoff & dead-letter', () => {
  it('retries with backoff and dead-letters after MAX_ATTEMPTS', async () => {
    const token = await adminToken();
    await request(app)
      .post('/api/webhooks')
      .set(as(token))
      .send({ event_type: 'evt.retry', url: 'https://example.invalid/hook' })
      .expect(201);

    // Enqueue one delivery via an ingested event (no trigger needed).
    await request(app).post('/api/events').set('X-Service-Token', 'test-service').send({ type: 'evt.retry' });

    fetchOutcome = 'fail';
    const delivery = async () =>
      (await request(app).get('/api/deliveries').set(as(token))).body.deliveries[0];

    let guard = 0;
    // Drive ticks, always jumping the clock to the next due time.
    while ((await delivery()).status !== 'dead' && guard++ < 20) {
      const current = await delivery();
      clock = Date.parse(current.next_attempt_at) + 1000;
      await request(app).post('/api/tick').set(as(token));
    }
    const d = await delivery();
    expect(d.status).toBe('dead');
    expect(d.attempts).toBe(MAX_ATTEMPTS);

    // A retry resets it to pending; a successful tick then delivers it.
    await request(app).post(`/api/deliveries/${d.id}/retry`).set(as(token)).expect(200);
    fetchOutcome = 'ok';
    await request(app).post('/api/tick').set(as(token));
    expect((await delivery()).status).toBe('delivered');
  });
});

describe('webhook & manual triggers', () => {
  it('fires a webhook trigger from the inbound hook receiver', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'wh', name: 'WH', definition: SIMPLE });
    const created = await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'wh', type: 'webhook', config: { event: 'inbound.ping' } })
      .expect(201);

    // A plain /api/events post must NOT fire a webhook-type trigger.
    const viaEvents = await request(app)
      .post('/api/events')
      .set('X-Service-Token', 'test-service')
      .send({ type: 'inbound.ping' });
    expect(viaEvents.body.matched).toBe(0);

    // The inbound hook receiver fires it.
    const viaHook = await request(app)
      .post(created.body.hook_path)
      .send({ type: 'inbound.ping', payload: { ref: 'R-1' } });
    expect(viaHook.status).toBe(202);
    expect(viaHook.body.matched).toBe(1);
  });

  it('gives each webhook trigger its own secret, stored hashed and shown once', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'wa', name: 'A', definition: SIMPLE });
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'wb', name: 'B', definition: SIMPLE });
    const a = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wa', type: 'webhook' });
    const b = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wb', type: 'webhook' });
    expect(a.body.hook_token).toMatch(/^whk_[A-Za-z0-9_-]{43}$/);
    expect(a.body.hook_token).not.toBe(b.body.hook_token);
    expect(a.body.hook_path).toBe(`/api/hooks/${a.body.hook_token}`);

    // Not in the database, not in the listing: only the digest is kept.
    const stored = db.prepare('SELECT hook_secret_hash FROM triggers WHERE id = ?').get(a.body.trigger_id) as {
      hook_secret_hash: string;
    };
    expect(stored.hook_secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(db.prepare('SELECT * FROM triggers').all())).not.toContain(a.body.hook_token);
    const listed = await request(app).get('/api/triggers').set(as(token));
    expect(JSON.stringify(listed.body)).not.toContain(a.body.hook_token);
    expect(JSON.stringify(listed.body)).not.toContain(stored.hook_secret_hash);

    // A's secret starts A's workflow and nothing else.
    const fired = await request(app).post(a.body.hook_path).send({ payload: { n: 1 } }).expect(202);
    const instance = db.prepare('SELECT workflow_key, trigger_id FROM workflow_instances WHERE id = ?').get(fired.body.instance_ids[0]);
    expect(instance).toEqual({ workflow_key: 'wa', trigger_id: a.body.trigger_id });

    // Other trigger types carry no secret.
    const manual = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wa', type: 'manual' });
    expect(manual.body.hook_token).toBeUndefined();
  });

  it('rotates a hook secret: the old URL stops at once, the new one works', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'wr', name: 'R', definition: SIMPLE });
    const created = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wr', type: 'webhook' });
    const rotated = await request(app).post(`/api/triggers/${created.body.trigger_id}/hook-secret`).set(as(token)).expect(200);
    expect(rotated.body.hook_token).not.toBe(created.body.hook_token);
    expect((await request(app).post(created.body.hook_path).send({})).status).toBe(404);
    expect((await request(app).post(rotated.body.hook_path).send({})).status).toBe(202);

    // Rotation is an admin act, and only for webhook triggers.
    expect((await request(app).post(`/api/triggers/${created.body.trigger_id}/hook-secret`)).status).toBe(401);
    const manual = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wr', type: 'manual' });
    expect((await request(app).post(`/api/triggers/${manual.body.trigger_id}/hook-secret`).set(as(token))).status).toBe(422);
    expect((await request(app).post('/api/triggers/999/hook-secret').set(as(token))).status).toBe(404);
  });

  it('answers a disabled trigger’s hook as unknown', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'wd', name: 'D', definition: SIMPLE });
    const created = await request(app).post('/api/triggers').set(as(token)).send({ workflow_key: 'wd', type: 'webhook' });
    await request(app).patch(`/api/triggers/${created.body.trigger_id}`).set(as(token)).send({ enabled: false }).expect(200);
    expect((await request(app).post(created.body.hook_path).send({})).status).toBe(404);
  });

  it('fires a manual trigger on demand and rejects non-manual triggers', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'man', name: 'Man', definition: SIMPLE });
    const manual = await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'man', type: 'manual', config: {} });
    const eventTrig = await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'man', type: 'event', config: { event: 'x' } });

    const fired = await request(app)
      .post(`/api/triggers/${manual.body.trigger_id}/fire`)
      .set(as(token))
      .send({ input: { by: 'ops' } });
    expect(fired.status).toBe(201);
    expect(fired.body.instance.current_step).toBe('a');

    const rejected = await request(app).post(`/api/triggers/${eventTrig.body.trigger_id}/fire`).set(as(token)).send({});
    expect(rejected.status).toBe(422);
  });

  it('toggles a trigger via PATCH', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'pt', name: 'PT', definition: SIMPLE });
    const trig = await request(app)
      .post('/api/triggers')
      .set(as(token))
      .send({ workflow_key: 'pt', type: 'event', config: { event: 'e' } });
    await request(app).patch(`/api/triggers/${trig.body.trigger_id}`).set(as(token)).send({ enabled: false }).expect(200);
    const list = await request(app).get('/api/triggers').set(as(token));
    const found = list.body.triggers.find((t: { id: number }) => t.id === trig.body.trigger_id);
    expect(found.enabled).toBe(false);
  });
});

describe('workflow versions & delivery filtering', () => {
  it('appends a new workflow version', async () => {
    const token = await adminToken();
    await request(app).post('/api/workflows').set(as(token)).send({ key: 'v', name: 'V', definition: SIMPLE });
    const v2 = await request(app)
      .post('/api/workflows/v/versions')
      .set(as(token))
      .send({ definition: { ...SIMPLE, steps: ['a', 'b', 'c', 'd'], transitions: { a: ['b'], b: ['c'], c: ['d'] } } });
    expect(v2.status).toBe(201);
    expect(v2.body.workflow.version).toBe(2);
  });

  it('filters deliveries by status', async () => {
    const token = await adminToken();
    await request(app).post('/api/webhooks').set(as(token)).send({ event_type: 'thing.happened', url: 'https://x.test/hook' });
    await request(app).post('/api/events').set('X-Service-Token', 'test-service').send({ type: 'thing.happened' });
    const pending = await request(app).get('/api/deliveries?status=pending').set(as(token));
    expect(pending.status).toBe(200);
    expect(pending.body.deliveries.length).toBe(1);
    expect(pending.body.deliveries.every((d: { status: string }) => d.status === 'pending')).toBe(true);
  });

  it('signs outbound deliveries with an X-Signature header', async () => {
    const headersSeen: Record<string, string>[] = [];
    const capturing = createApp({
      db,
      auth,
      now: () => clock,
      fetchImpl: async (_url, init) => {
        headersSeen.push((init?.headers ?? {}) as Record<string, string>);
        return { ok: true, status: 200 };
      },
    });
    const token = await adminToken();
    await request(capturing).post('/api/webhooks').set(as(token)).send({ event_type: 'sig.test', url: 'https://x.test/h' });
    await request(capturing).post('/api/events').set('X-Service-Token', 'test-service').send({ type: 'sig.test' });
    await request(capturing).post('/api/tick').set(as(token));
    expect(headersSeen.length).toBe(1);
    expect(Object.keys(headersSeen[0]!)).toContain('X-Signature');
  });
});

describe('identity seam', () => {
  it('accepts a PS-01-verified token when IDENTITY_URL is configured', async () => {
    const verifyCalls: string[] = [];
    const identityFetch = async (url: string, init?: { body?: string }) => {
      verifyCalls.push(url);
      const token = init?.body ? (JSON.parse(init.body).token as string) : '';
      return {
        ok: true,
        status: 200,
        json: async () => ({ valid: token === 'ps01-good', org_slug: 'acme', permissions: ['platform:admin'] }),
      };
    };
    const seamApp = createApp({
      db,
      auth: { ...auth, identityUrl: 'http://identity.test', identityOrg: 'acme' },
      now: () => clock,
      fetchImpl: mockFetch,
      identityFetch,
    });
    // A PS-01 session token (not this service's admin token) is accepted…
    expect((await request(seamApp).get('/api/workflows').set(as('ps01-good'))).status).toBe(200);
    // …and an invalid one is rejected.
    expect((await request(seamApp).get('/api/workflows').set(as('ps01-bad'))).status).toBe(401);
    expect(verifyCalls[0]).toContain('/api/tokens/verify');
  });
});

describe('security baseline', () => {
  it('boot guard refuses production defaults and passes real secrets', async () => {
    const { assertProductionConfig } = await import('../server/guard.js');
    const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(() =>
      assertProductionConfig([{ name: 'SESSION_SECRET', value: 'dev-secret-change-me' }], prod),
    ).toThrow(/SESSION_SECRET/);
    expect(() =>
      assertProductionConfig([{ name: 'SESSION_SECRET', value: 'a-real-64-char-secret' }], prod),
    ).not.toThrow();
    // Outside production the guard is silent even on defaults.
    expect(() =>
      assertProductionConfig([{ name: 'SESSION_SECRET', value: 'dev-secret-change-me' }], {} as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it('boot guard refuses an EMPTY secret, not just a defaulted one', async () => {
    const { assertProductionConfig } = await import('../server/guard.js');
    const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;

    // `SESSION_SECRET=` in a compose file reaches config as '', not undefined —
    // `??` does not fall back — which used to boot a service whose session HMAC
    // is keyed on the empty string and whose admin password is the empty string.
    for (const value of ['', ' ', '\t\n']) {
      expect(() => assertProductionConfig([{ name: 'SESSION_SECRET', value }], prod), `value ${JSON.stringify(value)}`)
        .toThrow(/SESSION_SECRET/);
    }
    expect(() =>
      assertProductionConfig(
        [
          { name: 'SESSION_SECRET', value: '' },
          { name: 'ADMIN_PASSWORD', value: 'change-me' },
        ],
        prod,
      ),
    ).toThrow(/ADMIN_PASSWORD[\s\S]*SESSION_SECRET|SESSION_SECRET[\s\S]*ADMIN_PASSWORD/);

    // An optional secret that is simply not configured stays allowed.
    expect(() => assertProductionConfig([{ name: 'OPTIONAL', value: undefined }], prod)).not.toThrow();
    // …and a blank one outside production is still only a dev concern.
    expect(() => assertProductionConfig([{ name: 'SESSION_SECRET', value: '' }], {} as NodeJS.ProcessEnv)).not.toThrow();
  });

  it('rate-limits login bursts and sets security headers', async () => {
    const { hardeningFromEnv } = await import('../server/hardening.js');
    const hardened = createApp({
      db,
      auth,
      now: () => clock,
      fetchImpl: mockFetch,
      hardening: { ...hardeningFromEnv({} as NodeJS.ProcessEnv), loginRateLimitRpm: 3 },
    });
    const first = await request(hardened).get('/api/health');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(first.headers['x-frame-options']).toBe('DENY');

    let limited = 0;
    for (let i = 0; i < 5; i++) {
      const res = await request(hardened).post('/api/login').send({ username: 'admin', password: 'nope' });
      if (res.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0); // burst beyond 3/min gets throttled
  });

  it('seam rejects a valid PS-01 token without platform:admin, and caches verdicts', async () => {
    let fetches = 0;
    const identityFetch = async (_url: string, init?: { body?: string }) => {
      fetches++;
      const token = init?.body ? (JSON.parse(init.body).token as string) : '';
      return {
        ok: true,
        status: 200,
        json: async () => ({ valid: true, org_slug: 'acme', permissions: token === 'has-perm' ? ['platform:admin'] : ['org:read'] }),
      };
    };
    const seamApp = createApp({
      db,
      auth: { ...auth, identityUrl: 'http://identity.cache-test', identityOrg: 'acme' },
      now: () => clock,
      fetchImpl: mockFetch,
      identityFetch,
    });
    // Valid session but no platform:admin → 401.
    expect((await request(seamApp).get('/api/workflows').set(as('no-perm'))).status).toBe(401);
    // With the permission → 200, and a repeat hits the cache (no extra fetch).
    expect((await request(seamApp).get('/api/workflows').set(as('has-perm'))).status).toBe(200);
    const before = fetches;
    expect((await request(seamApp).get('/api/workflows').set(as('has-perm'))).status).toBe(200);
    expect(fetches).toBe(before); // cached
  });
});
