import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { RENDERER_VERSION } from '../server/issued-documents.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { itIs } from './clock.js';

itIs('2026-12-15');

/**
 * Issued e-invoices are stored at their first delivery and served unchanged
 * afterwards (server/issued-documents.ts) — review finding H3 in
 * docs/E-RECHNUNG-REVIEW.md. Before, every download rendered the file again,
 * so any change to the renderer would have rewritten invoices already sent.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's'.repeat(32), ttlHours: 1, secureCookie: false };

let app: Express;
let db: Database.Database;
let cookie: string;

function germanSeller(): SellerConfig {
  return {
    name: 'Beispiel GmbH',
    addressLines: ['Hauptstraße 1', '80331 München', 'Deutschland'],
    vatId: 'DE123456789',
    iban: 'DE02 1203 0000 0000 2020 51',
    bic: 'BYLADEM1001',
    contactName: 'Erika Mustermann',
    phone: '+49 89 123456',
    email: 'rechnung@beispiel.de',
  };
}

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth, seller: germanSeller() });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const get = (url: string) => request(app).get(url).set('Cookie', cookie).buffer(true);

async function issued(customer: Record<string, unknown> = {}): Promise<number> {
  const c = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({
      name: 'Kunde AG',
      email: 'ap@kunde.de',
      vat_id: 'DE987654321',
      address: 'Kundenweg 5\n10115 Berlin',
      buyer_reference: '04011000-12345-03',
      ...customer,
    });
  expect(c.status).toBe(201);
  const draft = await request(app)
    .post('/api/invoices')
    .set('Cookie', cookie)
    .send({
      customer_id: c.body.id,
      lines: [
        { description: 'Beratung', quantity: 3, unit_price_cents: 33, vat_rate: 19 },
        { description: 'Fachbuch', quantity: 1, unit_price_cents: 1999, vat_rate: 7 },
      ],
    });
  expect(draft.status).toBe(201);
  const fin = await request(app).post(`/api/invoices/${draft.body.id}/finalize`).set('Cookie', cookie).send({ issue_date: '2026-10-21' });
  expect(fin.status).toBe(200);
  return draft.body.id as number;
}

const stored = (invoiceId: number) =>
  db.prepare('SELECT document, format, number, sha256, renderer, created_by, content FROM issued_documents WHERE invoice_id = ? ORDER BY id').all(invoiceId) as {
    document: string;
    format: string;
    number: string;
    sha256: string;
    renderer: string;
    created_by: string;
    content: Buffer;
  }[];

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

describe('an e-invoice is stored at its first delivery', () => {
  it('stores the file with its hash and serves exactly those bytes again', async () => {
    const id = await issued();
    const first = await get(`/api/invoices/${id}/xrechnung.xml`);
    expect(first.status).toBe(200);
    const bytes = Buffer.from(first.text, 'utf8');

    const rows = stored(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ document: 'invoice', format: 'xrechnung', number: 'INV-2026-0001', renderer: RENDERER_VERSION, created_by: 'admin' });
    expect(rows[0]!.content.equals(bytes)).toBe(true);
    expect(rows[0]!.sha256).toBe(sha256(bytes));
    expect(first.headers.etag).toBe(`"${sha256(bytes)}"`);

    const again = await get(`/api/invoices/${id}/xrechnung.xml`);
    expect(again.text).toBe(first.text);
    expect(stored(id)).toHaveLength(1);

    const status = await get(`/api/invoices/${id}/einvoice`);
    expect(status.body.issued).toEqual([
      expect.objectContaining({ document: 'invoice', format: 'xrechnung', sha256: sha256(bytes), renderer: RENDERER_VERSION }),
    ]);
  });

  it('keeps a delivered file when what it was rendered from changes, and renders an undelivered one live', async () => {
    const id = await issued();
    const xrechnung = (await get(`/api/invoices/${id}/xrechnung.xml`)).text;
    // Stand-in for any change behind a delivered file: a renderer fix, new
    // fonts, a code-list update — here the frozen buyer itself.
    const snapshot = JSON.parse((db.prepare('SELECT buyer_snapshot FROM invoices WHERE id = ?').get(id) as { buyer_snapshot: string }).buyer_snapshot);
    db.prepare('UPDATE invoices SET buyer_snapshot = ? WHERE id = ?').run(JSON.stringify({ ...snapshot, name: 'Changed Behind The Back AG' }), id);

    expect((await get(`/api/invoices/${id}/xrechnung.xml`)).text).toBe(xrechnung);
    // ZUGFeRD had not been delivered yet, so it is rendered (and stored) now.
    const zugferd = await get(`/api/invoices/${id}/zugferd.pdf`);
    expect(zugferd.status).toBe(200);
    expect((zugferd.body as Buffer).toString('latin1')).toContain('Changed Behind The Back AG');
    expect(stored(id).map((r) => r.format)).toEqual(['xrechnung', 'zugferd']);
  });

  it('stores each document of an invoice on its own: the invoice, its cancellation, a credit note', async () => {
    const credited = await issued();
    const note = await request(app)
      .post(`/api/invoices/${credited}/credit-notes`)
      .set('Cookie', cookie)
      .send({ reason: 'Ein Fachbuch zurück', lines: [{ description: 'Fachbuch', quantity: 1, unit_price_cents: 1999, vat_rate: 7 }] });
    expect(note.status).toBe(201);
    expect((await get(`/api/invoices/${credited}/xrechnung.xml`)).status).toBe(200);
    expect((await get(`/api/invoices/${credited}/xrechnung.xml?credit_note=${note.body.id}`)).status).toBe(200);
    expect(stored(credited).map((r) => [r.document, r.number])).toEqual([
      ['invoice', 'INV-2026-0001'],
      [`credit_note:${note.body.id}`, 'INV-2026-0001-GS1'],
    ]);

    const cancelled = await issued();
    await request(app).post(`/api/invoices/${cancelled}/cancel`).set('Cookie', cookie).send({ reason: 'Doppelt' });
    expect((await get(`/api/invoices/${cancelled}/zugferd.pdf?document=cancellation`)).status).toBe(200);
    expect(stored(cancelled).map((r) => [r.document, r.format, r.number])).toEqual([['cancellation', 'zugferd', 'INV-2026-0002-ST']]);
  });

  it('stores nothing it refuses', async () => {
    const id = await issued({ buyer_reference: null });
    expect((await get(`/api/invoices/${id}/xrechnung.xml`)).status).toBe(422);
    expect(stored(id)).toEqual([]);
  });

  it('refuses to change or delete a stored file in the database itself', async () => {
    const id = await issued();
    await get(`/api/invoices/${id}/xrechnung.xml`);
    expect(() => db.prepare("UPDATE issued_documents SET content = X'00' WHERE invoice_id = ?").run(id)).toThrow(/immutable/);
    expect(() => db.prepare('DELETE FROM issued_documents WHERE invoice_id = ?').run(id)).toThrow(/immutable/);
    expect(stored(id)).toHaveLength(1);
  });
});

/**
 * RENDERER_VERSION names the code that produced a stored file. It is only
 * worth something if it changes whenever the output does, so it is pinned to
 * the golden files: regenerating them after a renderer change fails here
 * until the version is bumped and its fingerprint recorded. When a case in
 * test/einvoice-cases.ts changed and the renderer did not, the version stays
 * and only its fingerprint is recorded again; the commit shows which it was.
 */
const FINGERPRINTS: Record<string, string> = {
  'mod-04-einvoice-1': '788a4b8c9e1bf791452b07c4f17cc92771c3cc665067e742e34a42f48966ab1f',
  // The PDF footer names the Steuernummer and register number (M2); the XML is unchanged.
  'mod-04-einvoice-2': '788a4b8c9e1bf791452b07c4f17cc92771c3cc665067e742e34a42f48966ab1f',
  // Decimal line rounding (M3); the PDF wraps texts and shows four decimals (M1); golden case `long`.
  'mod-04-einvoice-3': '6a7738bf0fedcc8d000191b4bc7194a4b8864566c9bb327b0e52270fd052d83c',
  // Electronic addresses with their own scheme, seller IDs as BT-29, both in the PDF too (M4, M8).
  'mod-04-einvoice-4': '6a7738bf0fedcc8d000191b4bc7194a4b8864566c9bb327b0e52270fd052d83c',
  // The service period as BG-14, ebInterface Period and PDF rows (M7); golden case `period`.
  'mod-04-einvoice-5': '1fd7021f4fb42788c8abe9c331301ff54ccf28bfedb1f342ec0484ad4f03ed13',
  // The PDF shows Š, Ž, Œ, Ÿ and strips the accent from letters WinAnsi lacks (N4); golden case `k` buys from Poland.
  'mod-04-einvoice-6': 'b732517ccc7b294fa422165c4c8e241e52b268729dddc2eae6f846926dfadfa6',
  // The BIC is written without spaces and in capitals (N2); no golden case had either.
  'mod-04-einvoice-7': 'b732517ccc7b294fa422165c4c8e241e52b268729dddc2eae6f846926dfadfa6',
  // Stornorechnung and Rechnungskorrektur instead of Gutschrift, in BT-20, BT-22 and the PDF/A title (N5).
  'mod-04-einvoice-8': '4d760a76a866ce5ab30e06c55f1b95706728230e39bfec77b4c19bee859cd834',
  // A printed postcode is read in the format of the address's country (N3); the cases carry theirs structured.
  'mod-04-einvoice-9': '4d760a76a866ce5ab30e06c55f1b95706728230e39bfec77b4c19bee859cd834',
  // Each line in its own unit (N7): CII unitCode, ebInterface Unit, the PDF's quantity; golden case `units`.
  // Recorded again for the cases alone: the domestic ones got a German buyer (N8),
  // and `taxno` its Geschäftsbriefangaben as BT-33, which a seller without them does not write;
  // and again for the new case `at-lebensmittel` (4.9 % VAT) — no other file changed.
  'mod-04-einvoice-10': '6b20d791d60dd9c4ff46cbdd708afca0604cdeb306cc7778bfda5c35a6c23452',
  // The PDF in the language the invoice was issued in, and "1 day" in the singular; the XML is unchanged.
  'mod-04-einvoice-11': '6b20d791d60dd9c4ff46cbdd708afca0604cdeb306cc7778bfda5c35a6c23452',
};

describe('the renderer version', () => {
  it('belongs to the golden files it renders', () => {
    const digest = createHash('sha256');
    for (const dir of ['einvoice', 'ebinterface']) {
      const path = join(import.meta.dirname, 'fixtures', dir);
      for (const name of readdirSync(path).sort()) {
        digest.update(`${dir}/${name}\0`).update(readFileSync(join(path, name))).update('\0');
      }
    }
    expect(
      digest.digest('hex'),
      'The golden files changed, so the renderer output did: bump RENDERER_VERSION in server/issued-documents.ts and record the new fingerprint here',
    ).toBe(FINGERPRINTS[RENDERER_VERSION]);
  });
});

describe('the plain PDF is a document too', () => {
  const text = async (url: string): Promise<string> => ((await get(url).expect(200)).body as Buffer).toString('latin1');

  it('is stored at its first delivery and stays as issued through payment, cancellation and an upgrade', async () => {
    const id = await issued();
    const before = await text(`/api/invoices/${id}/pdf`);
    expect(before).toContain('INV-2026-0001');
    expect(stored(id)).toMatchObject([{ document: 'invoice', format: 'pdf', number: 'INV-2026-0001', created_by: 'admin' }]);

    await request(app).post(`/api/invoices/${id}/payments`).set('Cookie', cookie).send({ amount_cents: 500 }).expect(201);
    expect(await text(`/api/invoices/${id}/pdf`)).toBe(before);
    const account = await text(`/api/invoices/${id}/pdf?view=account`);
    expect(account).toContain('BALANCE DUE');
    expect(before).not.toContain('BALANCE DUE');

    // A renderer from another year: the row is the file.
    const bytes = Buffer.from('%PDF-1.4 as it was');
    db.exec('DROP TRIGGER issued_documents_no_update');
    db.prepare('UPDATE issued_documents SET content = ? WHERE invoice_id = ?').run(bytes, id);
    expect(await text(`/api/invoices/${id}/pdf`)).toBe(bytes.toString('latin1'));
  });

  it('is as issued even when it is first fetched after a payment, and the statement is never stored', async () => {
    const id = await issued();
    await request(app).post(`/api/invoices/${id}/payments`).set('Cookie', cookie).send({ amount_cents: 500 }).expect(201);
    await get(`/api/invoices/${id}/pdf?view=account`).expect(200);
    expect(stored(id)).toEqual([]);
    expect(await text(`/api/invoices/${id}/pdf`)).not.toContain('BALANCE DUE');
  });

  it('stores credit notes and refuses one of another invoice', async () => {
    const id = await issued();
    const other = await issued();
    const note = await request(app).post(`/api/invoices/${id}/credit-notes`).set('Cookie', cookie)
      .send({ reason: 'Rabatt', lines: [{ description: 'Nachlass', quantity: 1, unit_price_cents: 10, vat_rate: 19 }] }).expect(201);
    const url = `/api/invoices/${id}/credit-notes/${note.body.id}/pdf`;
    expect(await text(url)).toBe(await text(url));
    expect(stored(id).map((d) => [d.document, d.format])).toEqual([[`credit_note:${note.body.id}`, 'pdf']]);
    await get(`/api/invoices/${other}/credit-notes/${note.body.id}/pdf`).expect(404);
  });
});

describe('an archive from before it held PDFs', () => {
  it('keeps its files and its triggers, and takes PDFs from then on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mod-04-archive-'));
    try {
      const path = join(dir, 'app.db');
      const old = openDb(path);
      const row = old.prepare("SELECT sql FROM sqlite_master WHERE name = 'issued_documents'").pluck().get() as string;
      old.exec(`DROP TABLE archive_deliveries; DROP TABLE issued_documents; ${row.replace(", 'pdf'", '')};
        INSERT INTO customers (id, name, created_at) VALUES (1, 'K', 'x');
        INSERT INTO invoices (id, number, customer_id, status, issue_date, created_at) VALUES (1, 'R-1', 1, 'sent', '2026-01-02', 'x');
        INSERT INTO issued_documents (id, invoice_id, document, format, number, filename, content_type, content, sha256, renderer, created_at, created_by)
          VALUES (7, 1, 'invoice', 'xrechnung', 'R-1', 'f', 't', x'01', 'h', 'r', 'x', 'ada')`);
      old.close();

      const migrated = openDb(path);
      expect(migrated.prepare('SELECT id, format, created_by FROM issued_documents').all()).toEqual([{ id: 7, format: 'xrechnung', created_by: 'ada' }]);
      migrated.exec(`INSERT INTO issued_documents (invoice_id, document, format, number, filename, content_type, content, sha256, renderer, created_at, created_by)
        VALUES (1, 'invoice', 'pdf', 'R-1', 'f', 't', x'02', 'h', 'r', 'x', 'ada')`);
      expect(() => migrated.exec('DELETE FROM issued_documents')).toThrow(/immutable/);
      expect(() => migrated.exec("UPDATE issued_documents SET number = 'x'")).toThrow(/immutable/);
      migrated.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
