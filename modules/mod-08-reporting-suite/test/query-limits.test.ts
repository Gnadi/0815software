import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { pruneExports } from '../server/exports.js';
import { ensureSourceDb } from '../server/seed.js';
import { openSourceDb, QueryError, runReportQuery } from '../server/source-db.js';

/** What a report may cost, and what it leaves behind. */

const auth = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const ENDLESS = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT COUNT(*) AS n FROM c';

let tmp: string;
let db: Database.Database;
let sourceDb: Database.Database;
let app: ReturnType<typeof createApp>;
let cookie: string;
let exportsDir: string;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'mod08-limits-'));
  ensureSourceDb(join(tmp, 'source.db'));
  sourceDb = openSourceDb(join(tmp, 'source.db'));
  db = openDb(':memory:');
  exportsDir = join(tmp, 'exports');
  app = createApp({ db, sourceDb, auth, exportsDir });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' })).headers['set-cookie']![0]!.split(';')[0]!;
});
afterAll(() => {
  sourceDb.close();
  rmSync(tmp, { recursive: true, force: true });
});

const report = async (sql: string) => request(app).post('/api/reports').set('Cookie', cookie).send({ name: `r ${Math.random()}`, sql });

describe('a query that yields nothing for hours', () => {
  it('is ended when its time is up, and the server answers meanwhile', async () => {
    const started = Date.now();
    const endless = runReportQuery(sourceDb, ENDLESS, {}, {}, 10, 700).catch((e: unknown) => e);
    await request(app).get('/api/health').expect(200);
    expect(Date.now() - started).toBeLessThan(600);
    const err = await endless;
    expect(err).toBeInstanceOf(QueryError);
    expect((err as QueryError).message).toBe('Query exceeded the 700ms time limit');
    // The next query gets a process that works.
    expect((await runReportQuery(sourceDb, 'SELECT COUNT(*) AS n FROM regions')).rows).toEqual([{ n: 5 }]);
  });

  it('more at once than there are processes: the others wait their turn', async () => {
    const slow = [1, 2, 3, 4].map(() => runReportQuery(sourceDb, ENDLESS, {}, {}, 10, 300).catch((e: Error) => e.message));
    const quick = runReportQuery(sourceDb, 'SELECT 1 AS one');
    expect(await Promise.all(slow)).toEqual(Array(4).fill('Query exceeded the 300ms time limit'));
    expect((await quick).rows).toEqual([{ one: 1 }]);
  });
});

describe('two columns of one name', () => {
  const sql = 'SELECT r.name, p.name FROM regions r, products p LIMIT 1';
  it('are refused when saving and when running, with the way out', async () => {
    const saved = await report(sql);
    expect(saved.status).toBe(422);
    expect(saved.body.details[0]).toMatchObject({ field: 'sql', message: expect.stringMatching(/called "name".* AS /) });
    const preview = await request(app).post('/api/preview').set('Cookie', cookie).send({ sql });
    expect([preview.status, preview.body.error]).toEqual([422, expect.stringMatching(/called "name"/)]);
    expect((await report('SELECT r.name AS region, p.name AS product FROM regions r, products p LIMIT 1')).status).toBe(201);
  });
});

describe('export files', () => {
  it('go with their report, and after the retention; the history stays', async () => {
    const made: { id: number; run: number; path: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const { id } = (await report('SELECT name FROM regions')).body as { id: number };
      const run = (await request(app).post(`/api/reports/${id}/run-now`).set('Cookie', cookie).send({}).expect(201)).body as { id: number; file_path: string };
      made.push({ id, run: run.id, path: run.file_path });
    }
    const [gone, old] = made as [(typeof made)[0], (typeof made)[0]];
    await request(app).delete(`/api/reports/${gone.id}`).set('Cookie', cookie).expect(200);
    expect([existsSync(gone.path), existsSync(old.path)]).toEqual([false, true]);

    // A file that is not an export is nobody's to delete here.
    writeFileSync(join(exportsDir, 'notes.txt'), 'x');
    utimesSync(join(exportsDir, 'notes.txt'), 0, 0);
    expect(pruneExports({ db, exportsDir })).toBe(0);
    expect(pruneExports({ db, exportsDir, exportRetentionDays: 30, now: () => Date.now() + 31 * 86_400_000 })).toBe(1);
    expect(readdirSync(exportsDir)).toEqual(['notes.txt']);
    const history = await request(app).get(`/api/runs?report_id=${old.id}`).set('Cookie', cookie);
    expect(history.body.runs[0]).toMatchObject({ id: old.run, status: 'ok', row_count: 5, file_path: null });
  });
});
