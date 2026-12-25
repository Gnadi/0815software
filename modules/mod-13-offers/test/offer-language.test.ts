import type { Express } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { speakAtHome } from '../server/language.js';
import { noopPlatform, type NotifyInfo } from '../server/platform.js';
import { offerDetail } from '../server/offers.js';
import { translatorFor } from '../shared/locales/index.js';

/** The offer and the mail that carries it are written in the company's language — and stay in the one they went out in. */
const seller = { name: 'Muster & Söhne', addressLines: ['Mühlgasse 1'], vatId: 'ATU00000000', email: 'a@b.example' };
const LINES = [{ description: 'Fenster streichen', quantity: 2.5, unit_price_cents: 10_000, vat_rate: 20, discount_percent: 10 }];

let db: Database.Database;
let app: Express;
let cookie: string;
let mails: NotifyInfo[];

beforeEach(async () => {
  db = openDb(':memory:');
  db.exec("INSERT INTO customers (id, name, contact_person, email, vat_id, created_at) VALUES (1, 'Käufer GmbH', 'Kim Käufer', 'k@b.example', 'ATU11111111', 'x')");
  mails = [];
  app = createApp({
    db,
    auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false },
    seller,
    publicBaseUrl: 'http://shop.test',
    platform: { ...noopPlatform, notify: async (mail) => void mails.push(mail) },
  });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'p' })).headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => speakAtHome('en'));

const draft = async (): Promise<number> =>
  (await request(app).post('/api/offers').set('Cookie', cookie).send({ customer_id: 1, title: 'Anstrich', valid_until: '2099-01-31', lines: LINES }).expect(201)).body.id;
const send = (id: number) => request(app).post(`/api/offers/${id}/send`).set('Cookie', cookie).send({}).expect(200);

/** The words on the page: the strings of the content stream, octal escapes undone. */
async function pdfTexts(id: number): Promise<string[]> {
  const res = await request(app).get(`/api/offers/${id}/pdf`).set('Cookie', cookie).buffer(true).parse((r, done) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c)).on('end', () => done(null, Buffer.concat(chunks)));
  });
  return [...(res.body as Buffer).toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map(([, s]) =>
    s!.replace(/\\(\d{3})/g, (_, o: string) => ({ 0x80: '€', 0x96: '–', 0x97: '—' })[parseInt(o, 8)] ?? String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, '$1'),
  );
}

describe('an offer sent by a company that writes German', () => {
  it('is a German document, umlauts and the euro sign included', async () => {
    await speakAtHome('de');
    const id = await draft();
    expect(await pdfTexts(id)).toEqual(expect.arrayContaining(['ENTWURF', 'ENTWURF — NOCH NICHT GESENDET']));
    await send(id);
    const texts = await pdfTexts(id);
    expect(texts).toEqual(expect.arrayContaining(['ANGEBOT', 'ANGEBOT FÜR', 'z. H. Kim Käufer', 'USt-IdNr. ATU11111111', 'GÜLTIG BIS', '31.01.2099', 'EINZELPREIS', '2,5', 'ZWISCHENSUMME', 'ZZGL. 20 % UST. AUF 225,00 €', 'GESAMTBETRAG BRUTTO', '270,00 €']));
    expect(texts.filter((s) => /\b(OFFER|VALID|TOTAL|This)\b/.test(s))).toEqual([]);
  });

  it('goes out with a German mail', async () => {
    await speakAtHome('de');
    const id = await draft();
    const { number } = (await send(id)).body as { number: string };
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe(`Ihr Angebot ${number}`);
    expect(mails[0]!.body).toMatch(/^Guten Tag, Käufer GmbH,\n\nbitte prüfen Sie unser Angebot .*http:\/\/shop\.test\/offer\//);
  });

  it('comes back as it went out after the setting changed; a draft follows the setting', async () => {
    const english = await draft();
    await send(english);
    const open = await draft();
    const before = await pdfTexts(english);
    expect(before).toEqual(expect.arrayContaining(['OFFER', '2099-01-31', '2.5', 'VAT 20% OF 225,00 €']));
    await speakAtHome('de');
    expect(await pdfTexts(english)).toEqual(before);
    expect(await pdfTexts(open)).toContain('GÜLTIG BIS');
  });
});

describe('the history of an offer', () => {
  it('is kept in English, with words the screen has a translation for', async () => {
    await speakAtHome('de');
    const id = await draft();
    const { number } = (await send(id)).body as { number: string };
    const revision = (await request(app).post(`/api/offers/${id}/revise`).set('Cookie', cookie).send({}).expect(201)).body.id;
    await send(revision);
    const notes = offerDetail(db, id).events.map((e) => e.note).filter((n) => n !== null);
    expect(notes).toEqual(['Revision in preparation', expect.stringMatching(/^Replaced by OFF-/)]);
    const { said } = await translatorFor('de');
    expect(notes.map(said)).toEqual(['Neue Fassung in Vorbereitung', expect.stringMatching(/^Ersetzt durch OFF-/)]);
    expect(said(`Revision of ${number}`)).toBe(`Neue Fassung von ${number}`);
  });

  it('refuses with the status named in the reader’s language', async () => {
    const id = await draft();
    const refused = await request(app).post(`/api/offers/${id}/withdraw`).set('Cookie', cookie).send({}).expect(409);
    expect(refused.body.error).toBe('Only a sent offer can be withdrawn (status: draft)');
    expect((await translatorFor('de')).said(refused.body.error)).toBe('Nur ein gesendetes Angebot kann zurückgezogen werden (Status: Entwurf)');
  });
});
