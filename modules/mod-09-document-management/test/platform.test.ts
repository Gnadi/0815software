import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { ServiceError } from '@0815software/platform-clients';
import type { Express } from 'express';
import type { Database } from 'better-sqlite3';
import type { MatterSummary } from '../shared/types.js';
import { createApp } from '../server/app.js';
import type { SessionConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { createMirror } from '../server/mirror.js';
import { buildPlatform, noopPlatform, type IndexInfo, type PlatformHooks } from '../server/platform.js';

const session: SessionConfig = { secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database;
let storageDir: string;

function makeApp(platform: PlatformHooks): Express {
  return createApp({ db, session, storageDir, maxUploadBytes: 1024 * 1024, platform });
}
async function editorCookieAndMatter(app: Express): Promise<{ cookie: string; matterId: number }> {
  const login = await request(app).post('/api/login').send({ username: 'theo', password: 'demo-theo' });
  const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
  const matters = (await request(app).get('/api/matters').set('Cookie', cookie)).body.matters as MatterSummary[];
  const matter = matters.find((m) => m.key === 'MAT-2026-014')!; // theo is editor here
  return { cookie, matterId: matter.id };
}

beforeEach(async () => {
  storageDir = mkdtempSync(join(tmpdir(), 'mod09-plat-'));
  db = openDb(':memory:');
  await seed(db, storageDir);
});
afterEach(() => rmSync(storageDir, { recursive: true, force: true }));

describe('platform integration on document upload', () => {
  it('mirrors the uploaded bytes and audits the upload', async () => {
    const calls: { version: number; bytes: Buffer; contentType: string }[] = [];
    const audits: string[] = [];
    const app = makeApp({
      ...noopPlatform,
      filesConfigured: true,
      async putVersion(_doc, version, bytes, contentType) { calls.push({ version, bytes, contentType }); },
      async audit(entry) { audits.push(entry.action); },
    });
    const { cookie, matterId } = await editorCookieAndMatter(app);
    const bytes = Buffer.from('hello document');
    await request(app)
      .post(`/api/matters/${matterId}/documents?title=Note&filename=note.txt`)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send(bytes)
      .expect(201);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(audits).toContain('document.uploaded');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.version).toBe(1);
    expect(calls[0]!.bytes.equals(bytes)).toBe(true);
    expect(calls[0]!.contentType).toContain('text/plain');
  });

  it('is a no-op when unconfigured (standalone)', async () => {
    expect(buildPlatform({})).toBe(noopPlatform);
    const app = createApp({ db, session, storageDir, maxUploadBytes: 1024 * 1024 });
    const { cookie, matterId } = await editorCookieAndMatter(app);
    await request(app)
      .post(`/api/matters/${matterId}/documents?title=N&filename=n.txt`)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send(Buffer.from('x'))
      .expect(201);
  });
});

describe('what PS-06 is sent', () => {
  it('the day the copy has to be kept until, and none where there is none', async () => {
    const puts: Record<string, unknown>[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method === 'PUT') puts.push({ url: req.url, ...(JSON.parse(Buffer.concat(chunks).toString()) as object) });
      res.writeHead(201, { 'Content-Type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const platform = buildPlatform({ filesUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceToken: 't' });
      await platform.putVersion(7, 1, Buffer.from('a'), 'text/plain', '2034-12-31');
      await platform.putVersion(8, 1, Buffer.from('a'), 'text/plain');
      expect(puts[0]).toMatchObject({ url: '/api/objects/documents/7%2Fv1', retain_until: '2034-12-31' });
      expect(puts[1]).not.toHaveProperty('retain_until');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('search and PS-09', () => {
  it('search answers from the module\'s own index — standalone, with no PS-09 at all', async () => {
    const app = createApp({ db, session, storageDir, maxUploadBytes: 1024 * 1024 });
    const { cookie, matterId } = await editorCookieAndMatter(app);
    await request(app)
      .post(`/api/matters/${matterId}/documents?title=Memo&filename=memo.txt`)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send(Buffer.from('Die Kaution beträgt 2.400 Euro.'))
      .expect(201);
    const res = await request(app).get('/api/search?q=kaution').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.hits.map((h: { title: string }) => h.title)).toEqual(['Memo']);
  });

  it('PS-09 gets the title, the text and the matter — and loses the document when it is deleted', async () => {
    const uploads: IndexInfo[] = [];
    const removed: number[] = [];
    let away = true;
    const platform: PlatformHooks = {
      ...noopPlatform,
      searchConfigured: true,
      async indexDocument(info) {
        if (away) throw new Error('PS-09 is away');
        uploads.push(info);
      },
      async unindexDocument(docId) {
        removed.push(docId);
      },
    };
    const app = makeApp(platform);
    const { cookie, matterId } = await editorCookieAndMatter(app);
    const created = await request(app)
      .post(`/api/matters/${matterId}/documents?title=Memo&filename=memo.txt`)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send(Buffer.from('Die Kaution beträgt 2.400 Euro.'))
      .expect(201);
    // Away while it was uploaded: noted, and made good once PS-09 is back.
    const jobs = () => db.prepare('SELECT target, document_id, error FROM mirror_jobs').all();
    await vi.waitFor(() => expect(jobs()).toEqual([{ target: 'search', document_id: created.body.document.id, error: 'PS-09 is away' }]));
    away = false;
    await createMirror(db, storageDir, platform).sync();
    expect(jobs()).toEqual([]);
    expect(uploads[0]).toMatchObject({ matterId, title: 'Memo', text: 'Die Kaution beträgt 2.400 Euro.' });

    // Deleting needs the owner of the matter.
    const owner = await request(app).post('/api/login').send({ username: 'mara', password: 'demo-mara' });
    await request(app).delete(`/api/documents/${created.body.document.id}`).set('Cookie', owner.headers['set-cookie']![0]!.split(';')[0]!).expect(200);
    await vi.waitFor(() => expect(removed).toEqual([created.body.document.id]));
  });

  it('re-indexing brings PS-06 and PS-09 in line with what is here; one refused file holds up nothing', async () => {
    const put: string[] = [];
    const indexed: number[] = [];
    const first = db.prepare('SELECT document_id FROM document_versions ORDER BY document_id, version_no').pluck().get() as number;
    const app = makeApp({
      ...noopPlatform,
      filesConfigured: true,
      searchConfigured: true,
      async putVersion(doc, version) {
        if (doc === first) throw new ServiceError(413, 'too large', null);
        put.push(`${doc}/v${version}`);
      },
      async indexDocument(info) {
        indexed.push(info.docId);
      },
    });
    const login = await request(app).post('/api/login').send({ username: 'admin', password: 'demo-admin' });
    await request(app).post('/api/admin/reindex').set('Cookie', login.headers['set-cookie']![0]!.split(';')[0]!).expect(200);
    const versions = db.prepare("SELECT document_id || '/v' || version_no FROM document_versions WHERE document_id <> ? ORDER BY document_id, version_no").pluck().all(first);
    await vi.waitFor(() => expect(indexed).toHaveLength(db.prepare('SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL').pluck().get() as number));
    expect(put.sort()).toEqual([...versions].sort());
    expect(new Set(db.prepare('SELECT document_id FROM mirror_jobs WHERE refused = 1').pluck().all())).toEqual(new Set([first]));
  });
});
