import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ServiceError } from '@0815software/platform-clients';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { sendToArchive } from '../server/document-archive.js';
import { noopPlatform, type ArchivedDocument, type PlatformHooks } from '../server/platform.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { itIs } from './clock.js';

itIs('2026-12-15');

/**
 * The copy of every issued document in PS-06 (server/document-archive.ts).
 * What it did not take is written down, shown, and sent again.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = { name: 'Muster GmbH', addressLines: ['Weg 1', '1020 Wien'], vatId: 'ATU12345678', iban: 'AT611904300234573201', bic: 'BKAUATWW' };

let db: Database.Database;
let app: Express;
let platform: PlatformHooks;
let cookie: string;
let taken: ArchivedDocument[];
let down: boolean;
let offered: number;
/** What the archive holds, as PS-06 does: the first bytes under a name stay, a day only moves later. */
let held: Map<string, { sha256: string; until: string }>;
/** A PS-06 from before retention: takes the file, knows no day. */
let older: boolean;

beforeEach(async () => {
  db = openDb(':memory:');
  taken = [];
  down = false;
  offered = 0;
  held = new Map();
  older = false;
  platform = {
    ...noopPlatform,
    async archiveDocument(document) {
      offered += 1;
      if (down) throw new Error('PS-06 is not reachable');
      const sha256 = createHash('sha256').update(document.content).digest('hex');
      if (older) {
        taken.push(document);
        return { sha256, retainUntil: null };
      }
      const before = held.get(document.filename);
      if (before && before.sha256 !== sha256) throw new ServiceError(409, `Object is retained until ${before.until}`, null);
      taken.push(document);
      const until = before && before.until > document.retainUntil ? before.until : document.retainUntil;
      held.set(document.filename, { sha256, until });
      return { sha256, retainUntil: until };
    },
  };
  await start(platform);
});

async function start(p: PlatformHooks): Promise<void> {
  app = createApp({ db, auth, seller, platform: p });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
}

const post = (url: string, body: object = {}) => request(app).post(url).set('Cookie', cookie).send(body);
const status = async () => (await request(app).get('/api/archive').set('Cookie', cookie).expect(200)).body;

async function issue(): Promise<number> {
  const c = await post('/api/customers', { name: 'Kunde', address: 'Weg 2\n1010 Wien' }).expect(201);
  const d = await post('/api/invoices', { customer_id: c.body.id, lines: [{ description: 'Arbeit', quantity: 1, unit_price_cents: 10_000, vat_rate: 20 }] }).expect(201);
  await post(`/api/invoices/${d.body.id}/finalize`, { issue_date: '2026-10-21' }).expect(200);
  return d.body.id as number;
}

describe('every issued document reaches the archive', () => {
  it('the invoice, its credit note and its cancellation, each once and as every download serves it', async () => {
    const id = await issue();
    const line = { description: 'Nachlass', quantity: 1, unit_price_cents: 100, vat_rate: 20 };
    await post(`/api/invoices/${id}/credit-notes`, { reason: 'Rabatt', lines: [line] }).expect(201);
    const second = await issue();
    await post(`/api/invoices/${second}/cancel`, { reason: 'Irrtum' }).expect(200);
    expect(taken.map((d) => d.filename)).toEqual(['INV-2026-0001.pdf', 'INV-2026-0001-GS1.pdf', 'INV-2026-0002.pdf', 'INV-2026-0002-ST.pdf']);
    const download = await request(app).get(`/api/invoices/${id}/pdf`).set('Cookie', cookie).buffer(true).expect(200);
    expect((download.body as Buffer).equals(taken[0]!.content)).toBe(true);
    await sendToArchive(db, platform, seller);
    expect(taken).toHaveLength(4);
    expect(await status()).toEqual({ configured: true, archived: 4, waiting: 0, failing: 0, last_error: null });
  });

  it('what an outage left out is said, and follows once the archive is back', async () => {
    down = true;
    const id = await issue(); // issuing itself does not fail
    expect(await status()).toEqual({ configured: true, archived: 0, waiting: 1, failing: 1, last_error: 'PS-06 is not reachable' });
    down = false;
    await sendToArchive(db, platform, seller);
    expect(taken.map((d) => d.filename)).toEqual(['INV-2026-0001.pdf']);
    expect(await status()).toMatchObject({ archived: 1, waiting: 0, failing: 0, last_error: null });
    expect(db.prepare('SELECT created_by FROM issued_documents WHERE invoice_id = ?').pluck().get(id)).toBe('admin');
  });

  it('invoices from before the archive was wired follow too', async () => {
    await start(noopPlatform);
    await issue();
    expect(await status()).toMatchObject({ configured: false, waiting: 1 });
    await sendToArchive(db, platform, seller);
    expect(taken.map((d) => d.filename)).toEqual(['INV-2026-0001.pdf']);
  });

  it('stops asking an archive that is down, instead of sending it years of invoices', async () => {
    await start(noopPlatform);
    for (let i = 0; i < 6; i += 1) await issue();
    down = true;
    await sendToArchive(db, platform, seller);
    expect(offered).toBe(3);
    down = false;
    await sendToArchive(db, platform, seller);
    expect(taken).toHaveLength(6);
  });

  it('does not count a copy with other bytes as one', async () => {
    platform.archiveDocument = async (document) => ({ sha256: 'f'.repeat(64), retainUntil: document.retainUntil });
    await issue();
    expect(await status()).toMatchObject({ archived: 0, failing: 1, last_error: 'The archive stored other bytes than it was sent' });
  });
});

describe('how long the archive has to keep it', () => {
  const inGermany: SellerConfig = { ...seller, vatId: 'DE123456789', addressLines: ['Weg 1', '10115 Berlin'] };
  const days = () => db.prepare('SELECT retain_until FROM archive_deliveries ORDER BY issued_document_id').pluck().all();

  it('from the end of the year on the document: seven years for an Austrian company, eight for a German one', async () => {
    const id = await issue();
    expect(taken[0]!.retainUntil).toBe('2033-12-31');
    expect(days()).toEqual(['2033-12-31']);

    // Its own date counts for a cancellation and a credit note, not the invoice's.
    await post(`/api/invoices/${id}/credit-notes`, { reason: 'Rabatt', lines: [{ description: 'Nachlass', quantity: 1, unit_price_cents: 100, vat_rate: 20 }] }).expect(201);
    const second = await issue();
    await post(`/api/invoices/${second}/cancel`, { reason: 'Irrtum' }).expect(200);
    db.exec('DROP TRIGGER credit_notes_no_update');
    db.prepare("UPDATE credit_notes SET issue_date = '2027-01-03'").run();
    db.prepare("UPDATE invoices SET cancelled_on = '2028-02-01' WHERE status = 'cancelled'").run();
    await sendToArchive(db, platform, inGermany);
    expect(Object.fromEntries([...held].map(([name, { until }]) => [name, until]))).toEqual({
      'INV-2026-0001.pdf': '2034-12-31',
      'INV-2026-0001-GS1.pdf': '2035-12-31',
      'INV-2026-0002.pdf': '2034-12-31',
      'INV-2026-0002-ST.pdf': '2036-12-31',
    });
    expect(days()).toEqual(['2034-12-31', '2035-12-31', '2034-12-31', '2036-12-31']);

    // Settled: nothing is sent again, and a shorter period does not take one back.
    const sent = offered;
    await sendToArchive(db, platform, inGermany);
    await sendToArchive(db, platform, seller);
    expect(offered).toBe(sent);
  });

  it('what the archive took before it knew retention gets its day once it does', async () => {
    older = true;
    for (let i = 0; i < 3; i += 1) await issue();
    expect(await status()).toMatchObject({ archived: 3, waiting: 0, failing: 0 });
    expect(days()).toEqual([null, null, null]);

    // Still the older one: asked with one document, not sent all of them every five minutes.
    offered = 0;
    await sendToArchive(db, platform, seller);
    expect(offered).toBe(1);

    older = false;
    await sendToArchive(db, platform, seller);
    expect(days()).toEqual(['2033-12-31', '2033-12-31', '2033-12-31']);
  });

  it('a copy stays one while the archive is away and cannot be asked to keep it longer', async () => {
    older = true;
    await issue();
    older = false;
    down = true;
    await sendToArchive(db, platform, seller);
    expect(await status()).toMatchObject({ archived: 1, waiting: 0, failing: 0, last_error: null });
  });

  it('says when the archive holds other bytes under that name, and sends the rest all the same', async () => {
    await start(noopPlatform);
    for (let i = 0; i < 5; i += 1) await issue();
    for (const n of [1, 2, 3, 4]) held.set(`INV-2026-000${n}.pdf`, { sha256: 'f'.repeat(64), until: '2033-12-31' });
    await sendToArchive(db, platform, seller);
    expect(taken.map((d) => d.filename)).toEqual(['INV-2026-0005.pdf']);
    await start(platform);
    expect(await status()).toMatchObject({ archived: 1, waiting: 4, failing: 4, last_error: 'Object is retained until 2033-12-31' });
  });

  it('a delivery from before the column is kept, without a day yet', async () => {
    await issue();
    db.exec('ALTER TABLE archive_deliveries DROP COLUMN retain_until');
    const file = join(mkdtempSync(join(tmpdir(), 'mod04-archive-')), 'old.db');
    db.exec(`VACUUM INTO '${file}'`);
    const upgraded = openDb(file);
    expect(upgraded.prepare('SELECT archived_at IS NOT NULL AS archived, retain_until FROM archive_deliveries').all()).toEqual([{ archived: 1, retain_until: null }]);
    upgraded.close();
    rmSync(dirname(file), { recursive: true });
  });
});
