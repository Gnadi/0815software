import type { Express } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { speakAtHome } from '../server/language.js';
import { translatorFor } from '../shared/locales/index.js';

/** Order confirmation and delivery note are written in the company's language — and stay in the one they went out in. */
let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false } });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'p' })).headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => speakAtHome('en'));

interface Made {
  id: number;
  note: number;
}

/** An order of 2,5 h, 1,5 of them delivered. */
async function order(): Promise<Made> {
  const { body } = await request(app)
    .post('/api/orders')
    .set('Cookie', cookie)
    .send({ customer: { name: 'Käufer GmbH', contact_person: 'Kim Käufer', vat_id: 'ATU11111111' }, customer_reference: 'B-77', lines: [{ description: 'Türen streichen', quantity: 2.5, unit_price_cents: 10_000, vat_rate: 20 }] })
    .expect(201);
  const note = await request(app).post(`/api/orders/${body.id}/delivery-notes`).set('Cookie', cookie).send({ lines: [{ order_line_id: body.lines[0].id, quantity: 1.5 }] }).expect(201);
  return { id: body.id, note: note.body.id };
}

/** The words on the page: the strings of the content stream, octal escapes undone. */
async function pdfTexts(path: string): Promise<string[]> {
  const res = await request(app).get(path).set('Cookie', cookie).expect(200).buffer(true).parse((r, done) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c)).on('end', () => done(null, Buffer.concat(chunks)));
  });
  return [...(res.body as Buffer).toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map(([, s]) =>
    s!.replace(/\\(\d{3})/g, (_, o: string) => (parseInt(o, 8) === 0x80 ? '€' : String.fromCharCode(parseInt(o, 8)))).replace(/\\(.)/g, '$1'),
  );
}

const confirmation = ({ id }: Made) => pdfTexts(`/api/orders/${id}/pdf`);
const deliveryNote = ({ note }: Made) => pdfTexts(`/api/delivery-notes/${note}/pdf`);
const ENGLISH = /\b(ORDER|DELIVERY|DELIVERED|ORDERED|NET|GROSS|UNIT|QTY|YOUR|Goods|recipient)\b/;

describe('the documents of a company that writes German', () => {
  it('are an Auftragsbestätigung and a Lieferschein', async () => {
    await speakAtHome('de');
    const made = await order();
    const paper = await confirmation(made);
    expect(paper).toEqual(expect.arrayContaining(['AUFTRAGSBESTÄTIGUNG', 'AUFTRAG NR.', 'IHR ZEICHEN', 'B-77', 'IHRE UST-IDNR.', 'EINZELPREIS', 'Türen streichen', '2,5', 'NETTO', 'UST.', 'BRUTTO', '300,00 €']));
    const slip = await deliveryNote(made);
    expect(slip).toEqual(expect.arrayContaining(['LIEFERSCHEIN', 'GELIEFERT AM', 'BESTELLT', 'GELIEFERT', '1,5', 'Datum, Unterschrift Empfänger', 'Ware in einwandfreiem Zustand erhalten']));
    expect([...paper, ...slip].filter((s) => ENGLISH.test(s))).toEqual([]);
  });

  it('come back as they went out after the setting changed', async () => {
    const made = await order();
    const before = [await confirmation(made), await deliveryNote(made)];
    expect(before[0]).toEqual(expect.arrayContaining(['ORDER CONFIRMATION', 'YOUR ORDER', 'GROSS']));
    expect(before[1]).toEqual(expect.arrayContaining(['DELIVERY NOTE', 'Date, signature recipient']));
    await speakAtHome('de');
    expect([await confirmation(made), await deliveryNote(made)]).toEqual(before);

    // A delivery written now is in the language of now, for the older order too.
    const { body } = await request(app).get(`/api/orders/${made.id}`).set('Cookie', cookie);
    const later = await request(app).post(`/api/orders/${made.id}/delivery-notes`).set('Cookie', cookie).send({ lines: [{ order_line_id: body.lines[0].id, quantity: 1 }] });
    expect(await pdfTexts(`/api/delivery-notes/${later.body.id}/pdf`)).toContain('LIEFERSCHEIN');
  });

  it('were English before the language was kept', () => {
    expect(['orders', 'delivery_notes'].map((t) => db.prepare(`SELECT dflt_value FROM pragma_table_info('${t}') WHERE name = 'language'`).pluck().get())).toEqual(["'en'", "'en'"]);
  });
});

describe('a refusal of MOD-03', () => {
  it('kept with the delivery note in English has a translation for the screen', async () => {
    const { said } = await translatorFor('de');
    expect(said('Only 3 of HW-1 in MUC-1, not 5')).toBe('Von HW-1 sind in MUC-1 nur 3 da, nicht 5');
    expect(said('missing 2 × HW-1, 1 × HW-2 in MUC-1')).toBe('es fehlen 2 × HW-1, 1 × HW-2 in MUC-1');
  });
});
