import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { collectInbox } from '../server/inbox-rules.js';
import { speakAtHome } from '../server/language.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';
import { lineError } from '../src/format';

/** What is particular to this module in German: approval tiers, states inside a sentence, and MOD-03's refusals. */
const TOKEN = 'test-machine-token';
let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, serviceToken: TOKEN });
  const login = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => speakAtHome('en'));

describe('the board and the inbox of a German reader', () => {
  it('names every state and every tier in German; addresses, numbers and names stay', async () => {
    const de = (await request(app).get('/api/summary?lang=de').set('X-Service-Token', TOKEN).expect(200)).body;
    const en = (await request(app).get('/api/summary').set('X-Service-Token', TOKEN).expect(200)).body;
    const badges = (s: typeof de) => s.lists.flatMap((l: { items: { badge: string }[] }) => l.items.map((i) => i.badge));
    expect(new Set(badges(en))).toEqual(new Set(['SUBMITTED', 'QUOTED', 'OPEN']));
    expect(new Set(badges(de))).toEqual(new Set(['EINGEREICHT', 'MIT ANGEBOT', 'OFFEN']));
    expect(de.lists[0].items.map((i: { id: string; href: string }) => [i.id, i.href])).toEqual(en.lists[0].items.map((i: { id: string; href: string }) => [i.id, i.href]));
  });

  it('says whose approval is next', async () => {
    const de = await translatorFor('de');
    const details = collectInbox(db, 'boss@example.com', 'manage').items.map((i) => i.detail!);
    expect(details.some((d) => d.endsWith('next: Department head'))).toBe(true);
    expect(details.map(de.said).every((d) => /als Nächstes: (Teamleitung|Abteilungsleitung|Finanzen)$/.test(d))).toBe(true);
  });
});

describe('what the server says', () => {
  it('has a German word for every state a refusal names', async () => {
    const de = await translatorFor('de');
    const pos = (await request(app).get('/api/pos?limit=50').set('Cookie', cookie).expect(200)).body.pos as { id: number; status: string }[];
    const said = new Map<string, string>();
    for (const po of pos.filter((p) => p.status !== 'ordered')) {
      const { body } = await request(app).post(`/api/pos/${po.id}/close`).set('Cookie', cookie).send({}).expect(409);
      expect(body.error).toBe(`Only ordered POs can be closed (status: ${po.status === 'approved' ? 'submitted' : po.status})`);
      said.set(po.status, /\(Status: (.*)\)$/.exec(de.said(body.error))![1]!);
    }
    expect(Object.fromEntries(said)).toEqual({ draft: 'Entwurf', submitted: 'eingereicht', approved: 'eingereicht', closed: 'abgeschlossen' });
  });

  it('is known in German for each reason MOD-03 gives, which the receipt keeps as it came', async () => {
    const de = await translatorFor('de');
    // PoDetail.tsx takes the kept text apart at ": " and "; ".
    const kept = 'The goods cannot be received: There is no product with SKU W-1; There is no warehouse MUC-1';
    expect(kept.split(/: |; /).map(de.said)).toEqual(['Die Ware kann nicht angenommen werden', 'Es gibt keinen Artikel mit der Nummer W-1', 'Es gibt kein Lager MUC-1']);
  });

  it('is shown with the line a person counts, not with the field of the request', () => {
    expect(lineError({ field: 'lines[2].quantity', message: 'Quantity must be a number greater than zero' })).toBe('Line 3: Quantity must be a number greater than zero');
    expect(lineError({ field: 'title', message: 'Title is required' })).toBe('Title is required');
  });
});

describe('a company that writes German', () => {
  it('stores and exports what it always did: states, reasons and column names are data', async () => {
    const before = (await request(app).get('/api/export/pos.csv?profile=GENERIC').set('Cookie', cookie).expect(200)).text;
    await speakAtHome('de');
    expect((await request(app).get('/api/export/pos.csv?profile=GENERIC').set('Cookie', cookie).expect(200)).text).toBe(before);
    const config = (await request(app).get('/api/config').set('Cookie', cookie).expect(200)).body;
    expect(config.tiers.map((t: { label: string }) => t.label)).toEqual(['Team lead', 'Department head', 'Finance']);
    const page = (await request(app).get('/api/pos?status=draft').set('Cookie', cookie).expect(200)).body;
    expect(page.pos.length).toBeGreaterThan(0);
    expect(page.pos.every((p: { status: string }) => p.status === 'draft')).toBe(true);
  });
});
