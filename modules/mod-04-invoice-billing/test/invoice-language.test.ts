import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { unicodeOf } from '../server/fonts.js';
import { speakAtHome } from '../server/language.js';
import { buildPlatform, noopPlatform } from '../server/platform.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';

/**
 * An invoice is a document in the company's language (DEFAULT_LANGUAGE) and
 * stays in the one it was issued in: what the customer holds must come out of
 * the archive in the same words, whatever the setting says by then.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = {
  name: 'Muster & Söhne GmbH',
  addressLines: ['Mühlgasse 1', '1010 Wien', 'Österreich'],
  vatId: 'ATU12345678',
  iban: 'AT611904300234573201',
  bic: 'BKAUATWW',
  contactName: 'Kim Muster',
  phone: '+43 1 2345678',
  email: 'rechnung@muster.example',
};
const CONSULTING = { description: 'Beratung', quantity: 2.5, unit: 'HUR', unit_price_cents: 10_000, vat_rate: 20 };
/** The words an English invoice is made of; none may be left on a German one. */
const ENGLISH = /\b(INVOICE|CREDIT|CANCELLATION|BILL TO|DATE|SERVICE|TERMS|NET TOTAL|GROSS|QTY|DESCRIPTION|PRICE|VAT|STANDARD BUSINESS|Payment|Please|Cancels|Partial|Reason|DUE|PAID)\b/;

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth, seller });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'pw' })).headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => speakAtHome('en'));

const post = (url: string, body: object) => request(app).post(url).set('Cookie', cookie).send(body);

async function draft(extra: object = {}, buyer: object = {}): Promise<number> {
  const customer = await post('/api/customers', { name: 'Käufer GmbH', email: 'ap@kunde.example', vat_id: 'ATU87654321', address: 'Hauptplatz 1\n8010 Graz', country_code: 'AT', buyer_reference: 'PO-1', ...buyer }).expect(201);
  return (await post('/api/invoices', { customer_id: customer.body.id, payment_terms_days: 14, delivery_date: '2026-01-30', lines: [CONSULTING], ...extra }).expect(201)).body.id;
}
async function issued(extra?: object, buyer?: object): Promise<number> {
  const id = await draft(extra, buyer);
  await post(`/api/invoices/${id}/finalize`, { issue_date: '2026-01-31', confirm_backdated: true }).expect(200);
  return id;
}

async function file(url: string): Promise<Buffer> {
  const res = await request(app).get(url).set('Cookie', cookie).buffer(true).parse((r, done) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c)).on('end', () => done(null, Buffer.concat(chunks)));
  });
  expect(res.status, url).toBe(200);
  return res.body as Buffer;
}
/** The words on the page: the strings of the content stream, escapes undone, codes as the characters they show. */
async function words(url: string): Promise<string[]> {
  return [...(await file(url)).toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map(([, s]) =>
    s!.replace(/\\([0-7]{3})|\\(.)/g, (_, octal?: string, plain?: string) => (octal ? String.fromCodePoint(unicodeOf(parseInt(octal, 8))!) : plain!)),
  );
}

describe('an invoice of a company that writes German', () => {
  beforeEach(() => speakAtHome('de'));

  it('names what § 11 UStG (AT) and § 14 UStG (DE) ask for in German, in both PDFs', async () => {
    const id = await issued();
    for (const url of [`/api/invoices/${id}/pdf`, `/api/invoices/${id}/zugferd.pdf`]) {
      const page = await words(url);
      expect(page, url).toEqual(expect.arrayContaining([
        'RECHNUNG', 'RECHNUNG AN', 'USt-IdNr. ATU87654321', 'RECHNUNGSNUMMER', 'AUSSTELLUNGSDATUM', '31.01.2026', 'LEISTUNGSDATUM', '30.01.2026',
        'ZAHLUNGSZIEL', '14 TAGE NETTO', '2,5 h', '20 %', 'NETTOSUMME', '250,00 €', 'UST. 20 % AUF 250,00 €', '50,00 €', 'GESAMTBETRAG BRUTTO', '300,00 €',
        'Muster & Söhne GmbH',
      ]));
      expect(page.join('\n')).toMatch(/fällig am 14\.02\.2026/);
      expect(page.filter((s) => ENGLISH.test(s)), url).toEqual([]);
      // One way to write a day on the page, not the XML's beside the reader's.
      expect(page.filter((s) => /\d{4}-\d{2}-\d{2}/.test(s)), url).toEqual([]);
    }
  });

  it.each([
    ['AE', 'Steuerschuldnerschaft des Leistungsempfängers', 'DE123456789'],
    ['K', 'Steuerfreie innergemeinschaftliche Lieferung', 'DE123456789'],
  ])('says why category %s carries no VAT', async (tax_exemption_category, wording, vat_id) => {
    const id = await issued({ tax_exemption_category, lines: [{ ...CONSULTING, vat_rate: 0 }] }, { vat_id, address: 'Kundenweg 5\n10115 Berlin', country_code: 'DE' });
    const page = await words(`/api/invoices/${id}/pdf`);
    expect(page.join('\n')).toContain(wording);
    expect(page.filter((s) => ENGLISH.test(s))).toEqual([]);
  });

  it('corrects and cancels it in German', async () => {
    const id = await issued();
    const note = await post(`/api/invoices/${id}/credit-notes`, { reason: 'Nachlass', issue_date: '2026-02-01', lines: [{ description: 'Nachlass', quantity: 1, unit_price_cents: 1000, vat_rate: 20 }] }).expect(201);
    const correction = await words(`/api/invoices/${id}/credit-notes/${note.body.id}/pdf`);
    expect(correction).toEqual(expect.arrayContaining(['RECHNUNGSKORREKTUR', 'Grund: Nachlass', '01.02.2026']));
    const other = await issued();
    await post(`/api/invoices/${other}/cancel`, { reason: 'Doppelt' }).expect(200);
    const reversal = await words(`/api/invoices/${other}/pdf?document=cancellation`);
    expect(reversal).toContain('STORNORECHNUNG');
    expect(reversal.join('\n')).toMatch(/Storniert die Rechnung \S+ vom 31\.01\.2026 vollständig\./);
    // "Gutschrift" is the self-billed invoice of § 14 Abs. 2 UStG, not a correction.
    expect([...correction, ...reversal].filter((s) => ENGLISH.test(s) || /gutschrift/i.test(s))).toEqual([]);
  });

  it('is announced by a German mail', async () => {
    const sent: Record<string, string>[] = [];
    const hub = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c)).on('end', () => {
        sent.push(JSON.parse(body));
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"id":1}');
      });
    });
    await new Promise<void>((done) => hub.listen(0, '127.0.0.1', done));
    try {
      const platform = buildPlatform({ notificationUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, serviceToken: 't' } as never);
      await platform.invoiceIssued({ number: 'INV-2026-0007', customerName: 'Käufer GmbH', customerEmail: 'ap@kunde.example', totalFormatted: '300,00 €' } as never);
      expect(sent).toMatchObject([{ subject: 'Rechnung INV-2026-0007' }]);
      expect(sent[0]!.body).toMatch(/Käufer GmbH[^]*INV-2026-0007[^]*300,00 €/);
      expect(sent[0]!.body).not.toMatch(/Dear|issued/);
    } finally {
      await new Promise((done) => hub.close(done));
    }
  });
});

describe('the language of an issued invoice', () => {
  it('outlasts the setting, in every format fetched for the first time later', async () => {
    const english = await issued();
    const open = await draft();
    expect(await words(`/api/invoices/${open}/pdf`)).toContain('DRAFT');
    await speakAtHome('de');
    // Nothing was fetched yet, so nothing is archived: it is the row that says English.
    expect(db.prepare('SELECT COUNT(*) AS n FROM issued_documents').get()).toEqual({ n: 0 });
    for (const query of ['pdf', 'zugferd.pdf', 'pdf?view=account']) {
      expect(await words(`/api/invoices/${english}/${query}`), query).toEqual(expect.arrayContaining(['INVOICE', 'BILL TO', '2026-01-31', 'VAT 20% OF 250,00 €']));
    }
    // What belongs to the invoice speaks its language; a draft is not issued yet.
    await post(`/api/invoices/${english}/cancel`, { reason: 'Twice' }).expect(200);
    expect(await words(`/api/invoices/${english}/pdf?document=cancellation`)).toContain('CREDIT NOTE · CANCELLATION');
    expect(await words(`/api/invoices/${open}/pdf`)).toContain('ENTWURF');
    // … and the other way round.
    const german = await issued();
    await speakAtHome('en');
    expect(await words(`/api/invoices/${german}/pdf`)).toContain('GESAMTBETRAG BRUTTO');
  });

  it('changes nothing in the e-invoice', async () => {
    const xml = async (language: string) => {
      await speakAtHome(language);
      const id = await issued();
      const number = (await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie)).body.number as string;
      return (await file(`/api/invoices/${id}/xrechnung.xml`)).toString().replaceAll(number, 'NO');
    };
    expect(await xml('de')).toBe(await xml('en'));
  });

  it('is English for everything issued before there was a choice', () => {
    const work = mkdtempSync(join(tmpdir(), 'invoice-language-'));
    try {
      const path = join(work, 'data.db');
      const before = openDb(path);
      seed(before);
      before.exec('ALTER TABLE invoices DROP COLUMN language');
      before.close();
      const after = openDb(path);
      expect(after.prepare("SELECT DISTINCT status = 'draft' AS draft, language FROM invoices ORDER BY draft").all()).toEqual([
        { draft: 0, language: 'en' },
        { draft: 1, language: null },
      ]);
      after.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('what stays as it is', () => {
  it('stores and sends states and units as data, whatever the company speaks', async () => {
    await speakAtHome('de');
    const id = await issued();
    const invoice = (await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie).expect(200)).body;
    expect(invoice).toMatchObject({ status: 'sent', language: 'de', lines: [{ unit: 'HUR' }] });
  });

  it('refuses in English, with words the screen has a translation for', async () => {
    await speakAtHome('de');
    const id = await issued();
    const refused = (await post(`/api/invoices/${id}/finalize`, {}).expect(409)).body.error;
    expect(refused).toBe('Only drafts can be finalized (status: sent)');
    expect((await translatorFor('de')).said(refused)).toBe('Nur Entwürfe können ausgestellt werden (Status: gesendet)');
  });

  it('writes a dunning mail in German, the language of its texts, even in an English house', async () => {
    const sent: { subject?: string; body?: string }[] = [];
    const hub = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c)).on('end', () => {
        sent.push(JSON.parse(body));
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"id":1}');
      });
    });
    await new Promise<void>((done) => hub.listen(0, '127.0.0.1', done));
    try {
      const platform = buildPlatform({ notificationUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, serviceToken: 't' } as never);
      expect(platform.dunningNoticeIssued).not.toBe(noopPlatform.dunningNoticeIssued);
      await platform.dunningNoticeIssued!({ levelName: '1. Mahnung', invoiceNumber: 'INV-2026-0007', customerEmail: 'ap@kunde.example', text: 'Wir bitten um Zahlung.', claimedFormatted: '300,00 €' } as never);
      expect(sent).toMatchObject([{ subject: '1. Mahnung – Rechnung INV-2026-0007', body: expect.stringContaining('Offener Betrag: 300,00 €') }]);
    } finally {
      await new Promise((done) => hub.close(done));
    }
  });
});

describe('a text the server joins from several', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('is taken apart by the screen, each part in German', async () => {
    vi.stubGlobal('window', { location: { href: 'http://localhost/' }, history: { state: null }, localStorage: { getItem: () => 'de', setItem: () => undefined } });
    vi.stubGlobal('document', { documentElement: { lang: 'en' } });
    const { startLanguage } = await import('../src/i18n');
    const { saidAbout, saidFiles, saidMatch } = await import('../src/server-texts');
    await startLanguage();
    expect(saidAbout('Only open bills can be paid — not open any more: SW-17 (scheduled), SW-18 (paid)')).toBe(
      'Nur offene Eingangsrechnungen können bezahlt werden – nicht mehr offen: SW-17 (im Zahlungslauf), SW-18 (bezahlt)',
    );
    expect(saidAbout('Cannot edit this bill: it is cancelled')).toBe('Diese Eingangsrechnung lässt sich nicht bearbeiten: sie ist storniert');
    expect(saidFiles('logo.png (a picture inside the text)')).toBe('logo.png (ein Bild im Text)');
    expect(saidMatch('1 line does not match: Bolt: 10 invoiced, 8 ordered (PO line 1)')).toBe('1 Position stimmt nicht überein: Bolt: 10 berechnet, 8 bestellt (Bestellposition 1)');
    // Words of a person's own stay hers.
    expect(saidAbout('Schrauben (neu)')).toBe('Schrauben (neu)');
  });
});
