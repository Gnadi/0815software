import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { MIGRATIONS, openDb } from '../server/db.js';
import { runMigrations } from '../server/migrations.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';

/**
 * An archived document stays as it is until its day is over: the route refuses
 * with a sentence, the database refuses whatever goes around the route.
 *
 * The triggers read the real clock, so the days here are reckoned from it.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};
const svc = { 'X-Service-Token': 'test-service' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

/** Days from the one that is the last to be over anywhere (UTC-12). */
const day = (offset: number) => new Date(Date.now() - 12 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const LATER = `${new Date().getUTCFullYear() + 8}-12-31`;

let db: Database.Database;
let app: Express;
let clock: number;

const put = (key: string, content: string, extra: object = {}) =>
  request(app).put(`/api/objects/invoices/${key}`).set(svc).send({ content_base64: b64(content), content_type: 'application/pdf', ...extra });
const del = (key: string) => request(app).delete(`/api/objects/invoices/${key}`).set(svc);
const read = async (key: string) => {
  const res = await request(app).get(`/api/objects/invoices/${key}`).set(svc).expect(200);
  return { ...res.body, text: Buffer.from(res.body.content_base64, 'base64').toString() };
};

beforeEach(async () => {
  db = openDb(':memory:');
  clock = Date.now();
  app = createApp({ db, auth, signingSecret: 'sign-secret', now: () => clock });
  await request(app).post('/api/buckets').set(svc).send({ name: 'invoices' }).expect(201);
});

describe('an object under retention', () => {
  it('refuses other bytes and a deletion, naming the day — the administrator too', async () => {
    expect((await put('a.pdf', 'one', { retain_until: LATER }).expect(201)).body.retain_until).toBe(LATER);

    const other = await put('a.pdf', 'two');
    expect(other.status).toBe(409);
    expect(other.body.error).toContain(LATER);
    const gone = await del('a.pdf');
    expect(gone.status).toBe(409);
    expect(gone.body.error).toContain(LATER);

    const { token } = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body as { token: string };
    await request(app).delete('/api/objects/invoices/a.pdf').set({ Authorization: `Bearer ${token}` }).expect(409);

    expect(await read('a.pdf')).toMatchObject({ text: 'one', retain_until: LATER });
  });

  it('takes the same bytes again as a retry, and changes nothing by it', async () => {
    const first = (await put('a.pdf', 'one', { retain_until: LATER, metadata: { by: 'mod-04' } }).expect(201)).body;
    clock += 60_000;
    // Without a day, with another type, with other metadata: what was archived stands.
    const again = await put('a.pdf', 'one', { content_type: 'text/html', metadata: {} });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first);
  });

  it('can be kept longer, never shorter', async () => {
    await put('a.pdf', 'one', { retain_until: LATER }).expect(201);
    const longer = `${Number(LATER.slice(0, 4)) + 2}-12-31`;
    expect((await put('a.pdf', 'one', { retain_until: longer }).expect(201)).body.retain_until).toBe(longer);
    expect((await put('a.pdf', 'one', { retain_until: LATER }).expect(201)).body.retain_until).toBe(longer);
    expect((await put('a.pdf', 'one', { retain_until: day(-1) }).expect(201)).body.retain_until).toBe(longer);
    await del('a.pdf').expect(409);
  });

  it('is held through its last day until that is over everywhere, and free after it', async () => {
    await put('today.pdf', 'one', { retain_until: day(0) }).expect(201);
    await put('today.pdf', 'two').expect(409);
    await del('today.pdf').expect(409);

    await put('yesterday.pdf', 'one', { retain_until: day(-1) }).expect(201);
    const replaced = await put('yesterday.pdf', 'two').expect(201);
    expect(replaced.body.retain_until).toBeNull();
    await del('yesterday.pdf').expect(200);
  });

  it('an object from before gets its day by being sent again', async () => {
    await put('a.pdf', 'one').expect(201);
    expect((await put('a.pdf', 'one', { retain_until: LATER }).expect(201)).body.retain_until).toBe(LATER);
    await del('a.pdf').expect(409);
  });

  it('without a day an object behaves as ever', async () => {
    expect((await put('ticket.png', 'one').expect(201)).body.retain_until).toBeNull();
    await put('ticket.png', 'two').expect(201);
    await del('ticket.png').expect(200);
  });

  it('shows the day in the metadata and the list, and counts what is held', async () => {
    await put('a.pdf', 'one', { retain_until: LATER });
    await put('b.pdf', 'one', { retain_until: day(-1) });
    await put('c.pdf', 'one');
    expect((await request(app).get('/api/objects/invoices/a.pdf/meta').set(svc)).body.retain_until).toBe(LATER);
    const list = (await request(app).get('/api/objects/invoices').set(svc)).body.objects as { retain_until: string | null }[];
    expect(list.map((o) => o.retain_until)).toEqual([LATER, day(-1), null]);
    expect((await request(app).get('/api/metrics')).text).toContain('files_objects_retained{service="ps-06"} 1');
  });

  it.each(['31.12.2034', '2034-02-30', '2034-12-31T00:00:00Z', 20341231, `${new Date().getUTCFullYear() + 102}-12-31`, '9999-12-31'])(
    'refuses %s as a day, for it could not be taken back',
    async (retain_until) => {
      const res = await put('a.pdf', 'one', { retain_until });
      expect(res.status).toBe(422);
      expect(res.body.details[0].field).toBe('retain_until');
      expect(db.prepare('SELECT COUNT(*) FROM objects').pluck().get()).toBe(0);
    },
  );
});

describe('the database holds it, whatever goes around the route', () => {
  const refused = /under retention/;
  const row = () => db.prepare("SELECT * FROM objects WHERE key = 'a.pdf'").get();

  it.each([
    ['a new content', "UPDATE objects SET content = x'00'"],
    ['a new checksum', "UPDATE objects SET sha256 = 'x'"],
    ['another key', "UPDATE objects SET key = 'b.pdf'"],
    ['an earlier day', "UPDATE objects SET retain_until = '2020-12-31'"],
    ['no day', 'UPDATE objects SET retain_until = NULL'],
    ['a deletion', 'DELETE FROM objects'],
    ['its bucket going', "DELETE FROM buckets WHERE name = 'invoices'"],
    [
      'a replacement',
      `INSERT OR REPLACE INTO objects (bucket, key, size, sha256, content, created_at, updated_at) VALUES ('invoices', 'a.pdf', 1, 'x', x'00', 'x', 'x')`,
    ],
  ])('refuses %s', async (_what, sql) => {
    await put('a.pdf', 'one', { retain_until: LATER }).expect(201);
    const before = row();
    expect(() => db.exec(sql)).toThrow(refused);
    expect(row()).toEqual(before);
  });

  it('refuses a date that does not compare as one', async () => {
    await put('a.pdf', 'one').expect(201);
    expect(() => db.exec("UPDATE objects SET retain_until = 'forever'")).toThrow(/CHECK/);
  });

  it('comes to a database from before it, whose objects stay free until they get a day', async () => {
    const old = openDb(':memory:');
    old.exec('DROP TABLE objects; DROP TABLE buckets; DELETE FROM schema_migrations');
    runMigrations(old, MIGRATIONS.slice(0, 1));
    old.exec(`INSERT INTO buckets VALUES ('invoices', 'x');
      INSERT INTO objects (bucket, key, size, sha256, content, created_at, updated_at) VALUES ('invoices', 'a.pdf', 3, 'x', 'one', 'x', 'x')`);
    expect(runMigrations(old, MIGRATIONS)).toBe(MIGRATIONS.length - 1);
    expect(old.prepare('SELECT key, retain_until FROM objects').all()).toEqual([{ key: 'a.pdf', retain_until: null }]);
    old.prepare('UPDATE objects SET retain_until = ?').run(LATER);
    expect(() => old.exec('DELETE FROM objects')).toThrow(refused);
    old.close();
  });
});
