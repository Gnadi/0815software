import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp, type AppOptions } from '../server/app.js';
import { openDb } from '../server/db.js';
import { formatNumber } from '../server/numbering.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};
const svc = { 'X-Service-Token': 'test-service' };
const as = (t: string) => ({ Authorization: `Bearer ${t}` });

let db: Database.Database;
let clock: number;
let app: Express;

function make(extra: Partial<AppOptions> = {}): Express {
  return createApp({ db, auth, now: () => clock, ...extra });
}

beforeEach(() => {
  db = openDb(':memory:');
  clock = Date.parse('2026-05-01T00:00:00Z');
  app = make();
});

describe('auth', () => {
  it('gates allocation', async () => {
    expect((await request(app).get('/api/health')).body).toEqual({ ok: true });
    expect((await request(app).post('/api/next').send({ scope: 'invoice' })).status).toBe(401);
  });
});

describe('formatNumber', () => {
  it('renders seq padding and calendar tokens', () => {
    const now = Date.parse('2026-03-07T00:00:00Z');
    expect(formatNumber('INV-{YYYY}-{seq:0000}', 42, now)).toBe('INV-2026-0042');
    expect(formatNumber('{YY}{MM}{DD}-{seq}', 5, now)).toBe('260307-5');
  });
});

describe('gapless allocation', () => {
  it('increments gaplessly within a scope', async () => {
    await request(app).post('/api/sequences').set(svc).send({ scope: 'invoice', format: 'INV-{YYYY}-{seq:0000}', period: 'year' }).expect(201);
    const a = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    const b = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    expect(a.body.formatted).toBe('INV-2026-0001');
    expect(b.body.formatted).toBe('INV-2026-0002');
    expect(b.body.value).toBe(2);
  });

  it('keeps separate scopes independent', async () => {
    const inv = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    const ord = await request(app).post('/api/next').set(svc).send({ scope: 'order' });
    expect(inv.body.value).toBe(1);
    expect(ord.body.value).toBe(1); // independent counters
  });

  it('restarts the counter on a new period (year)', async () => {
    await request(app).post('/api/sequences').set(svc).send({ scope: 'invoice', format: 'INV-{YYYY}-{seq:0000}', period: 'year' });
    const first = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    expect(first.body.formatted).toBe('INV-2026-0001');
    clock = Date.parse('2027-01-02T00:00:00Z'); // next year
    const second = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    expect(second.body.formatted).toBe('INV-2027-0001'); // restarted at 1
  });

  it('auto-creates a default config for an unknown scope', async () => {
    const res = await request(app).post('/api/next').set(svc).send({ scope: 'brand-new' });
    expect(res.status).toBe(201);
    expect(res.body.formatted).toBe('2026-0001');
  });

  it('rejects a format without a {seq} token', async () => {
    expect((await request(app).post('/api/sequences').set(svc).send({ scope: 'x', format: 'no-seq' })).status).toBe(422);
  });

  it('rejects a format that would repeat numbers across the periods it resets on', async () => {
    const configure = (format: string, period: string) =>
      request(app).post('/api/sequences').set(svc).send({ scope: 'x', format, period });
    // A yearly reset without the year re-issues INV-1 every January.
    expect((await configure('INV-{seq}', 'year')).status).toBe(422);
    expect((await configure('INV-{MM}-{seq}', 'month')).status).toBe(422); // month without the year
    expect((await configure('{YYYY}-{MM}-{seq}', 'day')).status).toBe(422);
    expect((await configure('INV-{YY}-{seq}', 'year')).status).toBe(201);
    expect((await configure('{YYYY}{MM}-{seq}', 'month')).status).toBe(201);
    expect((await configure('{YY}{MM}{DD}-{seq}', 'day')).status).toBe(201);
    expect((await configure('INV-{seq}', 'none')).status).toBe(201);
  });

  it('refuses to change the period once numbers were issued, so none is issued twice', async () => {
    const configure = (period: string) =>
      request(app).post('/api/sequences').set(svc).send({ scope: 'po', format: 'PO-{YYYY}-{seq}', period });
    await configure('none').expect(201);
    expect((await request(app).post('/api/next').set(svc).send({ scope: 'po' })).body.formatted).toBe('PO-2026-1');
    expect((await request(app).post('/api/next').set(svc).send({ scope: 'po' })).body.formatted).toBe('PO-2026-2');

    // none → year would start a fresh 2026 counter at 1: PO-2026-1 again.
    expect((await configure('year')).status).toBe(409);
    expect((await request(app).post('/api/next').set(svc).send({ scope: 'po' })).body.formatted).toBe('PO-2026-3');

    // Re-sending the same period (a new prefix, say) is still fine.
    await request(app).post('/api/sequences').set(svc).send({ scope: 'po', format: 'P-{YYYY}-{seq}', period: 'none' }).expect(201);
  });

  it('exposes the current value without incrementing', async () => {
    await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    const view = await request(app).get('/api/sequences/invoice').set(svc);
    expect(view.body.current.last_value).toBe(1);
    // peeking did not consume a number
    const nextOne = await request(app).post('/api/next').set(svc).send({ scope: 'invoice' });
    expect(nextOne.body.value).toBe(2);
  });
});

describe('concurrency (gapless under parallel allocation)', () => {
  it('never repeats or skips a value', async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, () => request(app).post('/api/next').set(svc).send({ scope: 'invoice' })),
    );
    const values = results.map((r) => r.body.value as number).sort((a, b) => a - b);
    expect(values).toEqual(Array.from({ length: 25 }, (_, i) => i + 1)); // 1..25, no gaps/dupes
  });
});

describe('identity seam', () => {
  it('accepts a PS-01-verified token when IDENTITY_URL is set', async () => {
    const identityFetch = async (_url: string, init?: { body?: string }) => {
      const tok = init?.body ? (JSON.parse(init.body).token as string) : '';
      return { ok: true, status: 200, json: async () => ({ valid: tok === 'ps01-good', org_slug: 'acme', permissions: ['platform:admin'] }) };
    };
    const seamApp = make({ auth: { ...auth, identityUrl: 'http://identity.test', identityOrg: 'acme' }, identityFetch });
    expect((await request(seamApp).post('/api/next').set(as('ps01-good')).send({ scope: 'invoice' })).status).toBe(201);
    expect((await request(seamApp).post('/api/next').set(as('ps01-bad')).send({ scope: 'invoice' })).status).toBe(401);
  });
});

describe('one document, one number', () => {
  const next = (body: object, token = 'test-service') => request(app).post('/api/next').set('X-Service-Token', token).send({ scope: 'invoice', ...body });
  beforeEach(async () => {
    await request(app).post('/api/sequences').set(svc).send({ scope: 'invoice', format: 'INV-{YYYY}-{seq:0000}', period: 'year' }).expect(201);
  });

  it('gives a repeated request the number it already drew', async () => {
    const first = await next({ key: 'invoice:7' }).expect(201);
    const again = await next({ key: 'invoice:7' }).expect(201);
    expect(again.body).toEqual(first.body);
    expect((await next({ key: 'invoice:8' })).body.formatted).toBe('INV-2026-0002');
  });

  it("keeps one caller's keys apart from another's", async () => {
    app = make({ auth: { ...auth, callers: [...auth.callers, serviceCaller('other', 'other-token', ['next'])] } });
    const a = await next({ key: 'invoice:7' }).expect(201);
    const b = await next({ key: 'invoice:7' }, 'other-token').expect(201);
    expect(b.body.formatted).not.toBe(a.body.formatted);
  });

  it("counts in the year of the document's date, not of the clock", async () => {
    clock = Date.parse('2027-01-01T00:30:00Z');
    expect((await next({ date: '2026-12-31' })).body.formatted).toBe('INV-2026-0001');
    expect((await next({ date: '2027-01-01' })).body.formatted).toBe('INV-2027-0001');
    for (const date of ['2026-02-30', '31.12.2026', 5]) await next({ date }).expect(422);
  });

  it('refuses the same document in another year, naming the number that waits', async () => {
    await next({ key: 'invoice:7', date: '2026-12-31' }).expect(201);
    const res = await next({ key: 'invoice:7', date: '2027-01-02' }).expect(409);
    expect(res.body.error).toMatch(/INV-2026-0001 was already drawn/);
  });

  it('goes on after the numbers a module gave out itself, and says which those were', async () => {
    expect((await next({ used_through: 41 })).body.formatted).toBe('INV-2026-0042');
    // Behind the counter it changes nothing.
    expect((await next({ used_through: 5, key: 'k' })).body.formatted).toBe('INV-2026-0043');
    await next({ used_through: -1 }).expect(422);
    const log = await request(app).get('/api/sequences/invoice/allocations').set(svc).expect(200);
    expect(log.body).toMatchObject({ total: 2, limit: 50, offset: 0 });
    expect(log.body.allocations).toEqual([
      { scope: 'invoice', value: 43, period_key: '2026', formatted: 'INV-2026-0043', key: 'k', skipped_from: null, caller: 'test', allocated_at: '2026-05-01T00:00:00Z' },
      { scope: 'invoice', value: 42, period_key: '2026', formatted: 'INV-2026-0042', key: null, skipped_from: 1, caller: 'test', allocated_at: '2026-05-01T00:00:00Z' },
    ]);
  });

  it('leaves a counter that restarts every month alone', async () => {
    await request(app).post('/api/sequences').set(svc).send({ scope: 'm', format: '{YYYY}{MM}-{seq}', period: 'month' }).expect(201);
    expect((await next({ scope: 'm', used_through: 41 })).body.formatted).toBe('202605-1');
  });

  it('never changes what it gave out', async () => {
    await next({}).expect(201);
    expect(() => db.prepare("UPDATE allocations SET formatted = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM allocations').run()).toThrow(/append-only/);
  });
});
