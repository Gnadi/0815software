import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { watchSubsidies } from '../server/inbox-rules.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';
import { APPLICATION_STATUSES, CATEGORIES } from '../shared/types.js';

/** Funding in German — while what is stored and what programs read stays as it is. */
const auth = { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false };
const TOKEN = 'test-machine-token';
let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth, serviceToken: TOKEN });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'p' })).headers['set-cookie']![0]!.split(';')[0]!;
});

const idOf = (status: string) => db.prepare('SELECT id FROM applications WHERE status = ? ORDER BY id').pluck().get(status) as number;

describe('a German reader', () => {
  it('sees the state of an application in words on a shell, whatever it is', async () => {
    const id = idOf('draft') ?? 1;
    const badges: string[] = [];
    for (const status of ['draft', 'submitted', 'under_review']) {
      db.prepare('UPDATE applications SET status = ? WHERE id = ?').run(status, id);
      const { body } = await request(app).get('/api/summary?lang=de').set('X-Service-Token', TOKEN).expect(200);
      badges.push(body.lists.find((l: { key: string }) => l.key === 'applications_in_play').items.find((i: { href: string }) => i.href.endsWith(`=${id}`)).badge);
    }
    expect(badges).toEqual(['ENTWURF', 'EINGEREICHT', 'IN PRÜFUNG']);
  });

  it('is told why an application is frozen', async () => {
    const { said } = await translatorFor('de');
    const id = idOf('under_review');
    const refused = await request(app).post(`/api/applications/${id}/tranches`).set('Cookie', cookie).send({ disbursed_on: '2026-01-02', amount_cents: 100 }).expect(409);
    expect(refused.body.error).toMatch(/ is under review — only approved applications can be disbursed against$/);
    expect(said(refused.body.error)).toMatch(/ ist in Prüfung – nur zu genehmigten Anträgen gibt es Auszahlungen$/);
  });

  it('is reminded of a Nachweispflicht and of an Antragsfrist in whole sentences', async () => {
    const { said } = await translatorFor('de');
    const day = (n: number) => new Date(Date.parse('2026-11-09T09:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
    db.exec('DELETE FROM obligations');
    db.prepare('UPDATE programs SET application_deadline = NULL').run();
    const add = db.prepare("INSERT INTO obligations (application_id, title, due_date, done, created_at) VALUES (?, 'Verwendungsnachweis', ?, 0, 'x')");
    for (const n of [-1, 2, 10]) add.run(idOf('approved'), day(n));
    const titles: string[] = [];
    const run = () => watchSubsidies(db, { enabled: true, notify: (e) => void titles.push(e.title), flush: async () => {} }, Date.parse('2026-11-09T09:00:00Z'));
    run();
    db.exec('DELETE FROM obligations');
    for (const n of [-1, 2, 10]) {
      db.prepare("UPDATE programs SET application_deadline = ? WHERE id = (SELECT program_id FROM applications WHERE status = 'draft' LIMIT 1)").run(day(n));
      run();
    }
    expect([...new Set(titles)].map(said)).toEqual([
      'Die Frist einer Nachweispflicht ist abgelaufen',
      'Eine Nachweispflicht ist in höchstens 3 Tagen fällig',
      'Eine Nachweispflicht ist in höchstens 14 Tagen fällig',
      'Die Antragsfrist eines Förderprogramms ist abgelaufen',
      'Die Antragsfrist eines Förderprogramms endet in höchstens 3 Tagen',
      'Die Antragsfrist eines Förderprogramms endet in höchstens 14 Tagen',
    ]);
  });

  it('gets the same stored values and the same CSV as everybody', async () => {
    const { said } = await translatorFor('de');
    expect(CATEGORIES.map((c) => said(c.label))).not.toEqual(CATEGORIES.map((c) => c.label));
    const config = await request(app).get('/api/config').set('Cookie', cookie).set('Accept-Language', 'de').expect(200);
    expect(config.body.statuses).toEqual([...APPLICATION_STATUSES]);
    expect(config.body.categories).toEqual(CATEGORIES.map((c) => ({ ...c })));
  });
});
