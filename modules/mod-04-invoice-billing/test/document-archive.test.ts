import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { sendToArchive } from '../server/document-archive.js';
import { noopPlatform, type ArchivedDocument, type PlatformHooks } from '../server/platform.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';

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

beforeEach(async () => {
  db = openDb(':memory:');
  taken = [];
  down = false;
  offered = 0;
  platform = {
    ...noopPlatform,
    async archiveDocument(document) {
      offered += 1;
      if (down) throw new Error('PS-06 is not reachable');
      taken.push(document);
      const { createHash } = await import('node:crypto');
      return createHash('sha256').update(document.content).digest('hex');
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
    platform.archiveDocument = async () => 'f'.repeat(64);
    await issue();
    expect(await status()).toMatchObject({ archived: 0, failing: 1, last_error: 'The archive stored other bytes than it was sent' });
  });
});
