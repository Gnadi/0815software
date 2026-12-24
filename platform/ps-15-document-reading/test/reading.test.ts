import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { speakAtHome } from '../server/language.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import type { AiPlatform, ExtractCall, ExtractAnswer } from '../server/ai.js';
import { ibanValid, parseAmount, readInvoiceText } from '../server/invoice-text.js';
import { decimalCents } from '../server/einvoice-read.js';
import { parseXml } from '../server/xml.js';
import type { InvoiceExtraction } from '../shared/types.js';
import { serviceCaller } from '../server/callers.js';
import { DomainError } from '../server/errors.js';
import { aiPlatform, type AiFetch } from '../server/ai.js';

/**
 * Reading a supplier invoice (server/reading.ts).
 *
 * The e-invoice readers are pinned against published sources, not our own
 * expectations: the EN 16931 example pair (test/fixtures/en16931 — the SAME
 * invoice in UBL 2.1 and in CII, from the European Commission's
 * eInvoicing-EN16931 repository, EUPL 1.2) must read to identical fields,
 * and MOD-04's own output — which its suite validates against the official
 * XSDs and schematron — must read back to what MOD-04 wrote.
 */

const auth: AuthConfig = { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('test', 'svc', ['*'])] };
const svc = { 'X-Service-Token': 'svc' };
const FIXTURES = join(import.meta.dirname, 'fixtures');
const file = (name: string) => readFileSync(join(FIXTURES, name));

let db: Database.Database;
let app: Express;

beforeEach(() => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
});

const extract = (body: Record<string, unknown>, a = app) => request(a).post('/api/read/invoice').set(svc).send(body);

/** PS-04 as this service sees it: what it was asked, and one answer. */
function fakeAi(answer: Partial<ExtractAnswer> & { data: Record<string, unknown> | null }): { ai: AiPlatform; asked: ExtractCall[] } {
  const asked: ExtractCall[] = [];
  return {
    asked,
    ai: {
      async extract(call) {
        asked.push(call);
        return { provider: 'anthropic', model: 'vision-model', ...answer };
      },
    },
  };
}
const extractFile = async (name: string, extra: Record<string, unknown> = {}) =>
  (await extract({ content_base64: file(name).toString('base64'), filename: name, ...extra }).expect(200)).body as InvoiceExtraction;

describe('structured e-invoices are read exactly', () => {
  it('the EN 16931 example reads the same from UBL and from CII', async () => {
    const ubl = await extractFile('en16931/ubl-tc434-example1.xml');
    const cii = await extractFile('en16931/CII_example1.xml');
    expect(ubl).toMatchObject({ source: 'e-invoice', syntax: 'ubl', embedded: false, provider: 'none' });
    expect(cii.syntax).toBe('cii');
    expect(ubl.fields).toEqual(cii.fields);
    expect(ubl.fields).toMatchObject({
      supplier_name: 'De Koksmaat',
      supplier_vat_id: 'NL8200.98.395.B.01',
      iban: 'NL57RABO0107307510',
      invoice_number: '12115118',
      issue_date: '2015-01-09',
      due_date: '2015-01-09',
      currency: 'EUR',
      net_cents: 22960,
      tax_cents: 2073,
      gross_cents: 25033,
      payable_cents: 25033,
    });
    expect(ubl.lines).toHaveLength(cii.lines.length);
    expect(ubl.lines[0]).toMatchObject({ description: 'PATAT FRITES 10MM 10KG', item_id: '166022', quantity: 2, net_cents: 1990 });
    // The lines read the same from both syntaxes, and add up to the net (BT-106 = BT-109 here).
    // (The published pair itself differs in unit codes — EA / H87 — and one description's
    // spelling, so those are not compared.)
    const money = (l: InvoiceExtraction['lines'][number]) => [l.item_id, l.quantity, l.unit_price_cents, l.net_cents, l.vat_rate];
    expect(ubl.lines.map(money)).toEqual(cii.lines.map(money));
    expect(ubl.lines.reduce((sum, l) => sum + l.net_cents!, 0)).toBe(ubl.fields.net_cents);
    expect(ubl.confidence.gross_cents).toBe('exact');
    expect(ubl.warnings).toEqual([]);
  });

  it('reads back what MOD-04 writes: XRechnung, ebInterface, and the XML inside a ZUGFeRD PDF', async () => {
    const xr = await extractFile('mod-04/standard-xrechnung.xml');
    expect(xr.fields).toMatchObject({ invoice_number: 'INV-2026-0042', supplier_vat_id: 'DE123456789', iban: 'DE02120300000000202051', bic: 'BYLADEM1001', net_cents: 125097, tax_cents: 23169, gross_cents: 148266, due_date: '2026-11-04' });
    // BT-10 (buyer reference) is not BT-13 (the purchase order): not taken as one.
    expect(xr.fields.po_number).toBeNull();

    const eb = await extractFile('mod-04/at-standard.xml');
    expect(eb).toMatchObject({ syntax: 'ebinterface' });
    expect(eb.fields).toMatchObject({ supplier_name: 'Muster & Söhne GmbH', supplier_vat_id: 'ATU12345678', po_number: '4500012345', net_cents: 126347, tax_cents: 24683, gross_cents: 151030 });

    const z = await extractFile('mod-04/zugferd.pdf');
    expect(z).toMatchObject({ source: 'e-invoice', syntax: 'cii', embedded: true });
    expect(z.fields).toMatchObject({ invoice_number: 'INV-2026-0001', net_cents: 53998, tax_cents: 9780, gross_cents: 63778 });
  });

  it('a cancellation is a credit note and says so', async () => {
    const st = await extractFile('mod-04/storno-xrechnung.xml');
    expect(st.fields.document_type).toBe('credit_note');
    expect(st.warnings[0]).toContain('credit note');
  });

  it('an XML that is not an e-invoice, or not XML at all, is refused — and entities expand into nothing', async () => {
    expect((await extract({ text: '' }).expect(422)).body.details[0].field).toBe('content_base64');
    const other = Buffer.from('<?xml version="1.0"?><order><id>1</id></order>').toString('base64');
    expect((await extract({ content_base64: other }).expect(422)).body.error).toContain('not an e-invoice');
    const broken = Buffer.from('<Invoice><ID>1</Invoice>').toString('base64');
    expect((await extract({ content_base64: broken }).expect(422)).body.error).toContain('not well-formed');
    const bomb = parseXml('<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;">]><x>&b;</x>');
    expect(bomb.text).toBe('&b;');
  });
});

describe('a generated PDF or pasted text is read from its labels', () => {
  it('reads MOD-04\'s printed invoice — label and amount on one baseline, drawn separately', async () => {
    const r = await extractFile('mod-04/invoice.pdf', { own: { names: ['Kunde AG'], vat_ids: ['DE987654321'] } });
    expect(r).toMatchObject({ source: 'text', syntax: null, provider: 'none' });
    expect(r.fields).toMatchObject({
      supplier_name: 'Beispiel GmbH',
      supplier_vat_id: 'DE123456789',
      iban: 'DE02120300000000202051',
      bic: 'BYLADEM1001',
      invoice_number: 'INV-2026-0001',
      issue_date: '2026-10-21',
      due_date: '2026-11-04',
      net_cents: 53998,
      tax_cents: 9780,
      gross_cents: 63778,
      po_number: 'PO-2026-0007',
      currency: 'EUR',
    });
    expect(r.confidence).toMatchObject({ gross_cents: 'found', supplier_name: 'guess' });
  });

  const GERMAN = `Elektro Huber GmbH · Industriestraße 4 · 4020 Linz
UID: ATU11223344
An: Kunde AG, Kundenweg 5, 10115 Berlin, USt-IdNr. DE987654321
Rechnung
Rechnungsnummer: 2026/1187
Rechnungsdatum: 21.10.2026
Lieferdatum: 15.10.2026
Ihre Bestellung: PO-2026-0007
Pos  Bezeichnung        Menge   Einzelpreis   Gesamt
1    Kabel NYM 3x1,5    100     1,20          120,00
2    Montage            8       75,00         600,00
Summe netto                                   720,00 €
USt 20 %                                      144,00 €
Gesamtbetrag                                  864,00 €
Zahlbar innerhalb von 14 Tagen ohne Abzug.
Bankverbindung: Raiffeisen OÖ · IBAN AT61 1904 3002 3457 3201 · BIC RZOOAT2L`;

  it('reads a typical Austrian invoice; never takes the buyer for the supplier', () => {
    const { fields, confidence, warnings } = readInvoiceText(GERMAN, { names: ['Kunde AG'], vat_ids: ['DE987654321'] });
    expect(fields).toMatchObject({
      supplier_name: 'Elektro Huber GmbH',
      supplier_vat_id: 'ATU11223344',
      iban: 'AT611904300234573201',
      bic: 'RZOOAT2L',
      invoice_number: '2026/1187',
      issue_date: '2026-10-21',
      po_number: 'PO-2026-0007',
      net_cents: 72000,
      tax_cents: 14400,
      gross_cents: 86400,
      currency: 'EUR',
    });
    // "within 14 days": a term, so the due date is derived — and says so.
    expect(fields.due_date).toBe('2026-11-04');
    expect(confidence.due_date).toBe('derived');
    expect(warnings).toEqual([]);
  });

  it('stacked labels, per-rate tax lines, a missing total derived — and nothing invented', () => {
    const text = `INVOICE
Invoice No.
A-77
Invoice date
2026-10-01
Due date
2026-10-31
Subtotal 1,000.00
VAT 10% 50.00
VAT 20% 160.00`;
    const { fields, confidence } = readInvoiceText(text);
    expect(fields).toMatchObject({ invoice_number: 'A-77', issue_date: '2026-10-01', due_date: '2026-10-31', net_cents: 100000, tax_cents: 21000, gross_cents: 121000 });
    expect(confidence.gross_cents).toBe('derived');
    expect(fields.iban).toBeNull();
    expect(fields.supplier_name).toBeNull();
  });

  it('an IBAN whose check digits fail is not taken, and the person is told', () => {
    const { fields, warnings } = readInvoiceText('Rechnung Nr. 5\nIBAN AT61 1904 3002 3457 3202\nGesamtbetrag 10,00');
    expect(fields.iban).toBeNull();
    expect(warnings[0]).toContain('check digits');
  });

  it('pasted text goes the same way, and totals that do not add up are flagged', async () => {
    const r = (await extract({ text: 'Rechnungsnummer R-1\nNettobetrag 100,00\nMwSt 20,00\nGesamtbetrag 125,00\nFällig am 30.11.2026' }).expect(200)).body as InvoiceExtraction;
    expect(r.source).toBe('text');
    expect(r.warnings).toContain('Net 100.00 + tax 20.00 is not the gross 125.00');
  });
});

describe('scans and models', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');

  it('without a model a scan is refused — the default never invents an invoice', async () => {
    const res = await extract({ content_base64: PNG }).expect(422);
    expect(res.body.error).toContain('vision model');
    // A model asked for with no AI platform to ask is said out loud, not swapped for the labels.
    expect((await extract({ content_base64: PNG, provider: 'anthropic' }).expect(422)).body.error).toBe('No AI platform is configured — set AI_URL to read with a model');
    expect((await extract({ text: 'Rechnungsnummer R-1', tier: 'small' }).expect(422)).body.error).toContain('AI_URL');
  });

  it('PS-04 reads it; the answer is held to the same shapes and checks, and PS-04 learns who the recipient is', async () => {
    const { ai, asked } = fakeAi({
      data: { document_type: 'invoice', supplier_name: 'Scan & Co KG', iban: 'AT61 1904 3002 3457 3201', invoice_number: 'S-9', issue_date: '2026-10-02', due_date: '2026-10-16', net: '100.00', tax: '20.00', gross: '120.00', currency: 'EUR' },
    });
    const withAi = createApp({ db, auth, ai });
    const r = (await extract({ content_base64: PNG, provider: 'anthropic', own: { names: ['Kunde AG'] } }, withAi).expect(200)).body as InvoiceExtraction;
    expect(r).toMatchObject({ source: 'model', provider: 'anthropic', model: 'vision-model' });
    expect(r.fields).toMatchObject({ supplier_name: 'Scan & Co KG', iban: 'AT611904300234573201', gross_cents: 12000, net_cents: 10000 });
    expect(r.confidence.gross_cents).toBe('model');
    expect(r.lines).toEqual([]);
    expect(asked[0]).toMatchObject({ provider: 'anthropic', content_type: 'image/png', personal_data: true });
    expect(asked[0]!.instructions).toContain('RECIPIENT (not the supplier) is: Kunde AG');
    expect(asked[0]!.schema).toMatchObject({ type: 'object', required: expect.arrayContaining(['invoice_number', 'gross']) });

    // An e-invoice is never sent to a model, even when one is asked for.
    const xml = await extract({ content_base64: file('en16931/CII_example1.xml').toString('base64'), provider: 'anthropic' }, withAi).expect(200);
    expect(xml.body.source).toBe('e-invoice');
    expect(asked).toHaveLength(1);
  });

  it('a class reads the text layer, and says which model of it answered', async () => {
    const routing = { tier: 'small', fallback_used: true, skipped: [{ model_id: 3, label: 'Gemma 4 E4B (local)', reason: 'busy' }] };
    const { ai, asked } = fakeAi({ data: { invoice_number: 'INV-2026-0001', gross: '637.78' }, provider: 'local', model: 'qwen3.5-4b', routing: routing as ExtractAnswer['routing'] });
    const r = (await extract({ content_base64: file('mod-04/invoice.pdf').toString('base64'), tier: 'small' }, createApp({ db, auth, ai })).expect(200)).body as InvoiceExtraction;
    expect(r).toMatchObject({ source: 'model', provider: 'local', model: 'qwen3.5-4b', routing });
    expect(r.fields.gross_cents).toBe(63778);
    expect(asked[0]).toMatchObject({ tier: 'small' });
    expect(asked[0]!.text).toContain('INV-2026-0001');
    expect(asked[0]!.provider).toBeUndefined();
    expect((await extract({ text: 'x', tier: 'small', provider: 'anthropic' }).expect(422)).body.details[0].field).toBe('tier');
  });

  describe('a model that read a text is held to it', () => {
    const TEXT = ['Muster GmbH', 'Rechnungsnummer: R-77', 'Rechnungsdatum: 01.10.2026', 'Fällig am: 15.10.2026', 'IBAN AT61 1904 3002 3457 3201', 'Nettobetrag 1.000,00', 'USt 20 % 200,00', 'Gesamtbetrag 1.200,00 EUR'].join('\n');
    const readBy = async (data: Record<string, unknown>, text = TEXT) =>
      (await extract({ text, tier: 'small', own: { ibans: ['DE02120300000000202051'] } }, createApp({ db, auth, ai: fakeAi({ data }).ai })).expect(200)).body as InvoiceExtraction;

    it('leaves empty what is nowhere on the document, and says so', async () => {
      const r = await readBy({ invoice_number: 'R-77', gross: '12000.00', net: '1000.00', iban: 'DE89 3704 0044 0532 0130 00', due_date: '2026-10-15' });
      expect(r.fields).toMatchObject({ gross_cents: null, iban: null, net_cents: 100_000, invoice_number: 'R-77' });
      expect(r.warnings.join('\n')).toMatch(/12,000\.00 as gross amount, which is not on the document/);
      expect(r.warnings.join('\n')).toMatch(/DE89370400440532013000 as IBAN, which is not on the document/);
      expect(r.confidence).not.toHaveProperty('gross_cents');
    });

    it('marks what is printed but labelled as something else', async () => {
      const r = await readBy({ invoice_number: 'R-77', gross: '1000.00', iban: 'AT611904300234573201', due_date: '2026-10-01' });
      expect(r.fields).toMatchObject({ gross_cents: 100_000, due_date: '2026-10-01' });
      expect(r.confidence).toMatchObject({ gross_cents: 'doubtful', due_date: 'doubtful', iban: 'model', invoice_number: 'model' });
      expect(r.warnings.join('\n')).toMatch(/the label on the invoice says 1,200\.00/);
    });

    it('never takes our own account for the supplier\'s, and accepts amounts however they are printed', async () => {
      const text = `${TEXT}\nIhr Konto DE02 1203 0000 0000 2020 51\nMenge 1 234,56\nPauschale 1.500`;
      const r = await readBy({ iban: 'DE02120300000000202051', net: '234.56', tax: '0', gross: '1500', invoice_number: 'R-77' }, text);
      expect(r.fields).toMatchObject({ iban: null, net_cents: 23_456, tax_cents: 0, gross_cents: 150_000 });
      expect(r.warnings.join('\n')).toMatch(/is your own/);
    });

    it('says nothing when model and document agree', async () => {
      const r = await readBy({ invoice_number: 'R-77', issue_date: '2026-10-01', due_date: '2026-10-15', gross: '1200.00', net: '1000.00', tax: '200.00', iban: 'AT611904300234573201' });
      expect(r.warnings).toEqual([]);
      expect(r.confidence.gross_cents).toBe('model');
    });
  });

  it('passes PS-04\'s refusal on to the module as it is', async () => {
    const refusing: AiPlatform = { extract: async () => Promise.reject(new DomainError(409, 'No model of the class small may read this')) };
    expect((await extract({ text: 'Rechnung', tier: 'small' }, createApp({ db, auth, ai: refusing })).expect(409)).body.error).toMatch(/may read/);
  });

  it('the log keeps that a document was read and how — never what it said', async () => {
    const r = await extractFile('mod-04/invoice.pdf');
    const rows = db.prepare('SELECT * FROM readings').all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ document_sha256: r.document_sha256, source: 'text', provider: 'none', warning_count: 0 });
    expect(JSON.stringify(rows[0])).not.toMatch(/Beispiel|DE02|637/);
  });

  it('takes a scan-sized body on this route only, and needs a caller', async () => {
    await request(app).post('/api/read/invoice').send({ text: 'x' }).expect(401);
    const big = Buffer.alloc(3 * 1024 * 1024, 0x41).toString('base64');
    expect((await extract({ content_base64: big }).expect(200)).body.source).toBe('text');
    await request(app).post('/api/login').send({ username: 'x'.repeat(100 * 1024) }).expect(413);
  });
});

describe('lines', () => {
  it('a model\'s lines are held to the same shapes; lines that do not add up to the net are flagged', async () => {
    const { ai } = fakeAi({
      data: {
        invoice_number: 'S-1',
        net: '150.00',
        gross: '180.00',
        tax: '30.00',
        due_date: '2026-11-30',
        lines: [
          { description: 'Widget', item_id: 'W-1', quantity: 10, unit: 'C62', unit_price: '10.00', net: '100.00', vat_rate: 20 },
          { description: 'Freight', net: 40 },
          { description: '   ', net: '999.00' },
          'not a line',
        ],
      },
    });
    const r = (await extract({ content_base64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'), provider: 'anthropic' }, createApp({ db, auth, ai })).expect(200)).body as InvoiceExtraction;
    expect(r.lines).toEqual([
      { description: 'Widget', item_id: 'W-1', quantity: 10, unit_code: 'C62', unit_price_cents: 1000, net_cents: 10000, vat_rate: 20 },
      { description: 'Freight', item_id: null, quantity: null, unit_code: null, unit_price_cents: null, net_cents: 4000, vat_rate: null },
    ]);
    expect(r.warnings).toContain('The lines add up to 140.00 net, the invoice says 150.00 — an allowance or charge on the whole invoice?');
  });

  it('ebInterface lines carry the supplier\'s article number when it has one', async () => {
    const eb = await extractFile('mod-04/at-standard.xml');
    expect(eb.lines.map((l) => [l.description, l.net_cents, l.vat_rate])).toEqual([
      ['Beratung', 99, 20],
      ['Fachbuch', 4998, 10],
      ['Pflanzen', 1250, 13],
      ['Lizenz', 120000, 20],
    ]);
    expect(eb.lines[0]!.item_id).toBeNull();
  });
});

describe('the small parts', () => {
  it('amounts, cents and IBANs', () => {
    expect(parseAmount('1.234,56')).toBe(123456);
    expect(parseAmount('1,234.56 €')).toBe(123456);
    expect(parseAmount('1 234,56')).toBe(123456);
    expect(parseAmount('12.2026')).toBeNull();
    expect(parseAmount('1,234,56')).toBeNull();
    expect(decimalCents('229.6')).toBe(22960);
    expect(decimalCents('0.335')).toBe(34);
    expect(decimalCents('-5.00')).toBe(-500);
    expect(ibanValid('DE02 1203 0000 0000 2020 51')).toBe(true);
    expect(ibanValid('DE02 1203 0000 0000 2020 52')).toBe(false);
  });
});

describe('the call to PS-04', () => {
  const call: ExtractCall = { instructions: 'Read it.', schema: { type: 'object' }, text: 'x', tier: 'small', personal_data: true };
  const answering = (status: number, json: unknown, seen: { url?: string; headers?: Record<string, string> } = {}): AiFetch => async (url, init) => {
    seen.url = url;
    seen.headers = init.headers;
    return { ok: status < 300, status, json: async () => json };
  };

  it('presents its own token at /api/extract and returns what PS-04 read', async () => {
    const seen: { url?: string; headers?: Record<string, string> } = {};
    const out = await aiPlatform('http://ai:4004/', 'own-token', 1000, answering(200, { data: { n: 1 }, provider: 'local', model: 'qwen3.5-4b' }, seen)).extract(call);
    expect(seen.url).toBe('http://ai:4004/api/extract');
    expect(seen.headers!['x-service-token']).toBe('own-token');
    expect(out).toEqual({ data: { n: 1 }, provider: 'local', model: 'qwen3.5-4b' });
  });

  it('passes a refusal on as it is, but its own rejected token and an outage as a 502', async () => {
    await expect(aiPlatform('http://ai', 't', 1000, answering(422, { error: 'The models of a class read text only' })).extract(call)).rejects.toMatchObject({ status: 422, message: 'The models of a class read text only' });
    await expect(aiPlatform('http://ai', 't', 1000, answering(403, { error: 'Not granted' })).extract(call)).rejects.toMatchObject({ status: 502, message: expect.stringContaining('PLATFORM_SERVICE_TOKEN') });
    await expect(aiPlatform('http://ai', 't', 1000, answering(503, { error: 'busy' })).extract(call)).rejects.toMatchObject({ status: 502 });
    const down: AiFetch = async () => Promise.reject(new Error('ECONNREFUSED'));
    await expect(aiPlatform('http://ai', 't', 1000, down).extract(call)).rejects.toMatchObject({ status: 502, message: expect.stringContaining('unreachable') });
  });
});

describe('the company’s language (DEFAULT_LANGUAGE)', () => {
  beforeEach(() => speakAtHome('de'));
  afterEach(() => speakAtHome('en'));

  it('is what the warnings are written in — amounts, dates and field names too', async () => {
    const r = (await extract({ text: 'Gutschrift\nNettobetrag 1.100,00\nMwSt 20,00\nGesamtbetrag 1.250,00' }).expect(200)).body as InvoiceExtraction;
    expect(r.warnings).toEqual([
      'Das liest sich wie eine Gutschrift, nicht wie eine Rechnung – das Geld steht Ihnen zu',
      'Netto 1.100,00 + Steuer 20,00 ergibt nicht brutto 1.250,00',
      'Nicht im Dokument oder nicht lesbar: Rechnungsnummer, Fälligkeitsdatum',
    ]);
    const { ai } = fakeAi({ data: { invoice_number: 'R-9', gross: '100.00', due_date: '2026-10-01' } });
    const m = (await extract({ text: 'Rechnungsnummer: R-9\nFällig am: 15.10.2026\nGesamtbetrag 100,00', tier: 'small' }, createApp({ db, auth, ai })).expect(200)).body as InvoiceExtraction;
    expect(m.warnings).toEqual(['Das Modell hat als Fälligkeitsdatum 01.10.2026 gelesen, auf der Rechnung steht 15.10.2026 – bitte vor dem Bezahlen vergleichen']);
  });
});
