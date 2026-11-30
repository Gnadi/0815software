import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Database } from 'better-sqlite3';
import type { DocumentSummary, MatterSummary } from '../shared/types.js';
import { createApp } from '../server/app.js';
import type { SessionConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';

/**
 * GET /api/documents is paged (`?limit=&offset=`): the matter-membership
 * check, the tag and the title search all run in SQL before LIMIT, so
 * `total` is what this person may see and nothing else. Tags arrive with the
 * page in one query. GET /api/matters stays whole, with its counts and the
 * person's role in one statement.
 */

const session: SessionConfig = { secret: 'test-secret', ttlHours: 1, secureCookie: false };

let app: Express;
let db: Database;
let storageDir: string;
let admin: string;
let iris: string;

async function login(username: string, password: string): Promise<string> {
  const res = await request(app).post('/api/login').send({ username, password });
  expect(res.status).toBe(200);
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

const get = (cookie: string, path: string) => request(app).get(path).set('Cookie', cookie);

beforeAll(async () => {
  storageDir = mkdtempSync(join(tmpdir(), 'mod09-paging-'));
  db = openDb(':memory:');
  await seed(db, storageDir);
  app = createApp({ db, session, storageDir, maxUploadBytes: 1024 * 1024 });
  admin = await login('admin', 'demo-admin');
  iris = await login('iris', 'demo-iris');
  // 70 more documents in a matter iris owns, every third one tagged.
  const matter = (await get(admin, '/api/matters')).body.matters.find((m: MatterSummary) => m.key.includes('033')) as MatterSummary;
  const insert = db.prepare("INSERT INTO documents (matter_id, title, created_by, created_at) VALUES (?, ?, 1, '2026-01-01T00:00:00Z')");
  const tag = db.prepare("INSERT INTO document_tags (document_id, tag) VALUES (?, 'bulk')");
  for (let i = 0; i < 70; i++) {
    const id = Number(insert.run(matter.id, `Bulk letter ${i}`).lastInsertRowid);
    if (i % 3 === 0) tag.run(id);
  }
});

afterAll(() => rmSync(storageDir, { recursive: true, force: true }));

describe('GET /api/documents paging', () => {
  it('returns 50 by default with the total, and pages through every document once', async () => {
    const live = (db.prepare('SELECT COUNT(*) AS n FROM documents WHERE deleted_at IS NULL').get() as { n: number }).n;
    const first = await get(admin, '/api/documents');
    expect(first.body.documents).toHaveLength(50);
    expect(first.body).toMatchObject({ total: live, limit: 50, offset: 0 });
    const ids: number[] = [];
    for (let offset = 0; offset < live; offset += 13) {
      const page = await get(admin, `/api/documents?limit=13&offset=${offset}`);
      expect(page.body.total).toBe(live);
      ids.push(...(page.body.documents as DocumentSummary[]).map((d) => d.id));
    }
    expect(ids).toHaveLength(live);
    expect(new Set(ids).size).toBe(live);
  });

  it('counts only what the person may see, and filters by tag and title before the page', async () => {
    const visible = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM documents d JOIN users u ON u.username = 'iris'
            WHERE d.deleted_at IS NULL AND d.matter_id IN (SELECT matter_id FROM matter_members WHERE user_id = u.id)`,
        )
        .get() as { n: number }
    ).n;
    expect((await get(iris, '/api/documents?limit=1')).body.total).toBe(visible);

    const tagged = await get(iris, '/api/documents?tag=bulk&limit=5');
    expect(tagged.body.total).toBe(24);
    expect(tagged.body.documents).toHaveLength(5);
    expect((tagged.body.documents as DocumentSummary[]).every((d) => d.tags.includes('bulk'))).toBe(true);

    const titled = await get(iris, '/api/documents?search=Bulk%20letter&limit=50&offset=50');
    expect(titled.body.total).toBe(70);
    expect(titled.body.documents).toHaveLength(20);
  });

  it('refuses a limit above 200 and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=ten', 'offset=-1']) {
      expect((await get(admin, `/api/documents?${q}`)).status, q).toBe(422);
    }
  });
});

describe('GET /api/matters', () => {
  it('carries each matter with the person’s role and live counts', async () => {
    const list = (await get(iris, '/api/matters')).body.matters as MatterSummary[];
    expect(list.length).toBeGreaterThan(0);
    for (const m of list) {
      const one = (await get(iris, `/api/matters/${m.id}`)).body.matter as MatterSummary;
      expect(m).toEqual(one);
    }
  });
});
