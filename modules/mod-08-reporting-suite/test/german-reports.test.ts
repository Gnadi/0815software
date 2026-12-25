import { readFileSync, readdirSync } from 'node:fs';
import type { Express } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { watchReports } from '../server/inbox-rules.js';
import { speakAtHome } from '../server/language.js';
import type { PersonEvent } from '../server/people.js';
import { translatorFor } from '../shared/locales/index.js';
import { buildApp } from './fixture.js';
import { unzip } from './unzip.js';

/** Reports in German: the words are, what is stored, sent and handed to another program is not. */
let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  app = buildApp({ db, auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false } });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'p' })).headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => speakAtHome('en'));

const post = (path: string, body: object) => request(app).post(path).set('Cookie', cookie).send(body);
/** One name with a figure of its own, one with less than nothing: a pie leaves the second out. */
const SQL = "SELECT 'Wien' AS region, 'Q1' AS quarter, 2.5 AS total UNION ALL SELECT 'Graz', 'Q1', -1";

async function chart(kind = 'pie', sql = SQL): Promise<{ report: number; id: number; embed: string }> {
  const report = (await post('/api/reports', { name: 'Umsatz', sql }).expect(201)).body.id;
  const id = (await post('/api/charts', { report_id: report, name: 'C', kind, x_column: 'region', y_column: 'total' }).expect(201)).body.id;
  return { report, id, embed: (await request(app).get(`/api/charts/${id}/embed`).set('Cookie', cookie)).body.path };
}
const image = async (path: string): Promise<string> => (await request(app).get(path).set('Cookie', cookie).buffer(true).parse((r, done) => {
  let text = '';
  r.on('data', (c: Buffer) => (text += c.toString())).on('end', () => done(null, text));
})).body as string;

describe('a chart', () => {
  it('is drawn in the language of the reader who is signed in', async () => {
    const { id } = await chart();
    const german = await image(`/api/charts/${id}/svg?lang=de`);
    expect(german).toContain('aria-label="Kreisdiagramm"');
    expect(german).toContain('1 Wert von null oder weniger ausgelassen');
    expect(german).toContain('2,5 (100,0 %)');
    const english = await image(`/api/charts/${id}/svg`);
    expect(english).toContain('aria-label="pie chart"');
    expect(english).toContain('1 value of zero or less left out');
    expect(english).toContain('2.5 (100.0 %)');
  });

  it('is in the company’s language where it is embedded, whatever the address asks for', async () => {
    const { embed } = await chart();
    expect(await image(`${embed}&lang=de`)).toContain('1 value of zero or less left out');
    await speakAtHome('de');
    expect(await image(embed)).toContain('1 Wert von null oder weniger ausgelassen');
  });

  it('says in that language why it cannot be drawn', async () => {
    const { report, embed } = await chart();
    await speakAtHome('de');
    db.prepare('UPDATE reports SET sql = ? WHERE id = ?').run("SELECT 'Wien' AS region, 1 AS other", report);
    expect(await image(embed)).toMatch(/Fehler im Diagramm: .*Spalte „total“/);
  });
});

describe('what a German screen sends and downloads', () => {
  it('is the stored key, never the word shown for it', () => {
    const dir = new URL('../src/components/', import.meta.url);
    const translated = readdirSync(dir).flatMap((file) =>
      [...readFileSync(new URL(file, dir), 'utf8').matchAll(/<option[^>]*value=\{(?:t|said)\([^}]*\}|useState(?:<[^>]*>)?\(t\([^)]*\)/g)].map(([found]) => `${file}: ${found}`),
    );
    expect(translated).toEqual([]);
  });

  it('is the same CSV for everybody, and a workbook with a German row of totals', async () => {
    const { report } = await chart();
    const csv = async (lang: string) => (await request(app).get(`/api/reports/${report}/export.csv?lang=${lang}`).set('Cookie', cookie).expect(200)).text;
    expect(await csv('de')).toBe(await csv('en'));
    expect(await csv('de')).toMatch(/region,quarter,total\r?\n/);
    const totals = async (lang: string) => {
      const res = await request(app)
        .get(`/api/reports/${report}/export.xlsx?lang=${lang}&pivot_row=region&pivot_measure=total&pivot_aggregation=sum`)
        .set('Cookie', cookie)
        .buffer(true)
        .parse((r, done) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c)).on('end', () => done(null, Buffer.concat(chunks)));
        });
      return unzip(res.body as Buffer).get('xl/worksheets/sheet2.xml')!.toString();
    };
    expect(await totals('de')).toContain('<t>Summe</t>');
    expect(await totals('en')).toContain('<t>Total</t>');
  });
});

describe('what the server says about a report', () => {
  it('reaches a German reader in whole sentences', async () => {
    const { said } = await translatorFor('de');
    const say = async (sql: string) => said((await post('/api/preview', { sql })).body.error);
    expect(await say('SELECT * FROM no_such_table')).toBe('Die Abfrage ist fehlerhaft: no such table: no_such_table');
    expect(await say('SELECT 1 AS a, 2 AS a')).toMatch(/^Zwei Spalten heißen „a“/);
    expect(said('Bis must be a number')).toBe('Bis muss eine Zahl sein');
  });

  it('tells a threshold by its direction, and one row as one', async () => {
    const { said } = await translatorFor('de');
    const at = '2026-11-09T09:00:00Z';
    db.prepare("INSERT INTO reports (id, name, sql, created_at, updated_at) VALUES (1, 'Offen', 'SELECT 1', ?, ?)").run(at, at);
    db.prepare("INSERT INTO schedules (id, report_id, interval, format, enabled, created_at, created_by) VALUES (1, 1, 'daily', 'csv', 1, ?, 'ada@acme.test')").run(at);
    const sent: PersonEvent[] = [];
    const people = { enabled: true, notify: (e: PersonEvent) => void sent.push(e), flush: async () => {} };
    watchReports(db, people);
    for (const rows of [1, 3]) db.prepare("INSERT INTO runs (report_id, schedule_id, trigger, status, started_at, finished_at, row_count) VALUES (1, 1, 'scheduled', 'ok', ?, ?, ?)").run(at, at, rows);
    watchReports(db, people);
    expect(sent.map((e) => said(e.title))).toEqual(['Ein geplanter Bericht ist fertig', 'Ein geplanter Bericht ist fertig']);
    expect(sent.map((e) => said(e.detail ?? ''))).toEqual(['Offen · 1 Zeile', 'Offen · 3 Zeilen']);
    expect(said('Offen · open_cents = 7 (above 5)')).toBe('Offen · open_cents = 7 (über 5)');
    expect(said('Offen · open_cents = 3 (below 5)')).toBe('Offen · open_cents = 3 (unter 5)');
  });
});
