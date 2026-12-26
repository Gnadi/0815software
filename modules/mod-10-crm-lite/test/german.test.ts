import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { speakAtHome } from '../server/language.js';
import { STAGES } from '../server/pipeline-config.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';

/** What is particular to this module in German: the pipeline's stages, which are configuration, and the kinds of contact. */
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

const get = (path: string) => request(app).get(path).set('Cookie', cookie).expect(200);
const post = (path: string, body: object) => request(app).post(path).set('Cookie', cookie).send(body);

describe('the pipeline in German', () => {
  it('has a word for every stage that is configured, as a label and as a badge', async () => {
    const de = await translatorFor('de');
    expect(STAGES.map((s) => de.said(s.label))).toEqual(['Lead', 'Qualifiziert', 'Angebot', 'Verhandlung', 'Gewonnen', 'Verloren']);
    expect(STAGES.map((s) => de.said(s.label.toUpperCase()))).toEqual(['LEAD', 'QUALIFIZIERT', 'ANGEBOT', 'VERHANDLUNG', 'GEWONNEN', 'VERLOREN']);
  });

  it('names stages and kinds of contact in German on a board; titles and addresses stay', async () => {
    db.prepare("UPDATE activities SET due_date = '2999-01-01' WHERE due_date IS NOT NULL").run();
    const read = async (query: string) => (await request(app).get(`/api/summary${query}`).set('X-Service-Token', TOKEN).expect(200)).body.lists as { items: { badge: string; title: string; href: string }[] }[];
    const en = await read('');
    const de = await read('?lang=de');
    expect(new Set(en[0]!.items.map((i) => i.badge))).toEqual(new Set(['CALL', 'EMAIL', 'MEETING']));
    expect(new Set(de[0]!.items.map((i) => i.badge))).toEqual(new Set(['ANRUF', 'E-MAIL', 'TERMIN']));
    expect(new Set(de[1]!.items.map((i) => i.badge))).toEqual(new Set(['LEAD', 'QUALIFIZIERT', 'ANGEBOT', 'VERHANDLUNG']));
    expect(de.map((l) => l.items.map((i) => [i.title, i.href]))).toEqual(en.map((l) => l.items.map((i) => [i.title, i.href])));
  });
});

describe('what the server says about a decided deal', () => {
  it('is a whole German sentence, for a won one and a lost one', async () => {
    const de = await translatorFor('de');
    const deals = (await get('/api/deals?limit=50')).body.deals as { id: number; stage: string }[];
    const refused = async (stage: string) => (await post(`/api/deals/${deals.find((d) => d.stage === stage)!.id}/stage`, { stage: 'lead' }).expect(409)).body.error as string;
    expect(await refused('won')).toBe('Deal is won and terminal — reopen it before moving it again');
    expect(de.said(await refused('won'))).toMatch(/^Die Verkaufschance ist gewonnen und abgeschlossen/);
    expect(de.said(await refused('lost'))).toMatch(/^Die Verkaufschance ist verloren und abgeschlossen/);
    // MOD-13 shows this one: which way it was decided stands inside the sentence.
    expect(de.said('Only a deal still in play can be quoted — this one is won')).toMatch(/diese ist gewonnen$/);
  });
});

describe('a company that writes German', () => {
  it('keeps stages, labels and the CSV as they are stored', async () => {
    const csv = (await get('/api/deals.csv')).text;
    await speakAtHome('de');
    expect((await get('/api/deals.csv')).text).toBe(csv);
    const config = (await get('/api/config')).body;
    expect(config.stages.map((s: { label: string }) => s.label)).toEqual(STAGES.map((s) => s.label));
    expect(config.activity_types).toEqual(['call', 'email', 'meeting', 'note']);
  });
});
