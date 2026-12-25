import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { eraseEmployee } from '../server/profile.js';
import { speakAtHome } from '../server/language.js';
import { TIME_TRACKING_ANSWERS } from '../server/platform.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';

/** What is particular to this module in German: field names and days inside a message, and what MOD-11 answered. */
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
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  await speakAtHome('en');
});

/** The screens' own client, as a browser with this language has it. */
async function screens(language: string) {
  vi.stubGlobal('window', { location: { href: 'http://localhost/' }, localStorage: { getItem: () => language } });
  vi.stubGlobal('navigator', { languages: [] });
  vi.stubGlobal('document', { documentElement: {} });
  vi.resetModules();
  await (await import('../src/i18n')).startLanguage();
  return import('../src/api');
}

/** Refused by the server, read by the screens. */
async function shown(language: string, path: string, body: object): Promise<string[]> {
  const refused = await request(app).post(path).set('Cookie', cookie).send(body).expect(422);
  return (refused.body.details as { field: string; message: string }[]).map((await screens(language)).fieldMessage);
}

describe('a form that was refused', () => {
  it('names its fields as they stand on it, in both languages', async () => {
    const [en, de] = [await shown('en', '/api/employees', {}), await shown('de', '/api/employees', {})];
    expect(en).toContain('Job title is required (max 120 characters)');
    expect(de).toContain('Position ist erforderlich (höchstens 120 Zeichen)');
    expect(de).toContain('Wählen Sie eine Abteilung');
    expect([...en, ...de].filter((m) => /[a-z]_[a-z]/.test(m))).toEqual([]);
  });

  it('writes a day as the reader does', async () => {
    const [person] = (await request(app).get('/api/employees?status=active&limit=1').set('Cookie', cookie).expect(200)).body.employees as { id: number; start_date: string }[];
    const early = { last_day: '2001-02-03' };
    const [y, m, d] = person!.start_date.split('-');
    expect(await shown('en', `/api/employees/${person!.id}/offboard`, early)).toEqual([`They started on ${person!.start_date} — the last day cannot be before it`]);
    expect(await shown('de', `/api/employees/${person!.id}/offboard`, early)).toEqual([`Der Eintritt war am ${d}.${m}.${y} – der letzte Arbeitstag kann nicht davor liegen`]);
  });
});

describe('what a screen does after a refusal', () => {
  it('follows from its status, never from its text: that comes in the language of the reader', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'components');
    const deciding = readdirSync(dir).filter((f) => /\.test\(\w+\.message\)|\.message\.(includes|startsWith|match)\(/.test(readFileSync(join(dir, f), 'utf8')));
    expect(deciding).toEqual([]);
  });
});

describe('what stays as it is stored', () => {
  it('a state is shown in German on a board, and stays a word of the API', async () => {
    const de = (await request(app).get('/api/summary?lang=de').set('X-Service-Token', TOKEN).expect(200)).body;
    expect(de.lists[0].items.every((i: { badge: string }) => i.badge === 'AKTIV')).toBe(true);
    expect(de.lists[1].items[0].subtitle).toMatch(/^\d+ Personen$/);
    const page = (await request(app).get('/api/employees?status=active').set('Cookie', cookie).expect(200)).body;
    expect(new Set(page.employees.map((e: { status: string }) => e.status))).toEqual(new Set(['active']));
  });

  it('the CSV and the name of an erased person are the same in a company that writes German', async () => {
    const csv = () => request(app).get('/api/employees/export.csv').set('Cookie', cookie).expect(200);
    const before = (await csv()).text;
    await speakAtHome('de');
    expect((await csv()).text).toBe(before);
    const gone = db.prepare('SELECT id FROM employees WHERE last_day < ?').get('2026-01-01') as { id: number };
    eraseEmployee(db, gone.id, 'hr@example.com');
    expect(db.prepare('SELECT name FROM employees WHERE id = ?').get(gone.id)).toEqual({ name: `Former employee ${gone.id}` });
  });
});

it('MOD-11 answers in English, and HR reads each answer in German', async () => {
  const de = await translatorFor('de');
  for (const answer of TIME_TRACKING_ANSWERS) expect(de.said(answer.replace('{n}', '2'))).not.toBe(answer.replace('{n}', '2'));
  expect(de.said('Time tracking answered 502')).toBe('Die Zeiterfassung hat mit 502 geantwortet');
  expect(de.said('Time tracking does not answer: fetch failed')).toBe('Die Zeiterfassung antwortet nicht: fetch failed');
});
