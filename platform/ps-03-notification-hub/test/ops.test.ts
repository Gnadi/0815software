import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { speakAtHome } from '../server/language.js';
import { serviceCaller } from '../server/callers.js';

const auth = { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('test', 'stack', ['*'])] };
let app: Express;
let db: Database.Database;

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth, resendApiKey: null, now: () => Date.parse('2026-11-09T02:00:00Z') });
});

const events = () => db.prepare('SELECT recipient, category, urgency, oncall, title FROM notify_events ORDER BY id').all();

describe('the stack telling its administrators about itself', () => {
  it('reaches nobody until the administrator names recipients', async () => {
    const res = await request(app).post('/api/ops/events').set('X-Service-Token', 'stack').send({ kind: 'backup-failed', title: 'Nightly backup failed', key: 'b1' });
    expect(res.body).toEqual({ recorded: 0, skipped: 0 });
  });

  it('a failed backup goes to the ops recipients, now and through quiet hours', async () => {
    const set = await request(app).put('/api/notify/settings').set('X-Service-Token', 'stack').send({ ops_recipients: ['Ops@Acme.test', 'cto@acme.test'] });
    expect(set.body.ops_recipients).toEqual(['ops@acme.test', 'cto@acme.test']);
    await request(app).post('/api/ops/events').set('X-Service-Token', 'stack').send({ kind: 'backup-failed', title: 'Nightly backup failed', detail: 'ps07 mod04', key: 'b1' }).expect(201);
    expect(events()).toEqual([
      { recipient: 'ops@acme.test', category: 'operations', urgency: 'now', oncall: 1, title: 'Nightly backup failed' },
      { recipient: 'cto@acme.test', category: 'operations', urgency: 'now', oncall: 1, title: 'Nightly backup failed' },
    ]);
  });

  it('takes Alertmanager’s webhook with the stack token as Bearer: firing now, resolved in the digest', async () => {
    await request(app).put('/api/notify/settings').set('X-Service-Token', 'stack').send({ ops_recipients: ['ops@acme.test'] });
    const payload = (status: string) => ({
      version: '4',
      status,
      alerts: [{ status, labels: { alertname: 'ModuleDown', instance: 'invoicing:3004' }, annotations: { summary: 'A module stopped answering' }, startsAt: '2026-11-09T01:55:00Z', fingerprint: 'abc' }],
    });
    expect((await request(app).post('/api/alerts/alertmanager').send(payload('firing'))).status).toBe(401);
    await request(app).post('/api/alerts/alertmanager').set('Authorization', 'Bearer stack').send(payload('firing')).expect(200);
    // Alertmanager repeats itself; one notification per alert and state.
    await request(app).post('/api/alerts/alertmanager').set('Authorization', 'Bearer stack').send(payload('firing')).expect(200);
    await request(app).post('/api/alerts/alertmanager').set('Authorization', 'Bearer stack').send(payload('resolved')).expect(200);
    expect(events()).toEqual([
      { recipient: 'ops@acme.test', category: 'operations', urgency: 'now', oncall: 1, title: 'Stack alert: A module stopped answering' },
      { recipient: 'ops@acme.test', category: 'operations', urgency: 'digest', oncall: 0, title: 'Resolved: A module stopped answering' },
    ]);
  });

  it('refuses ops recipients that are not addresses', async () => {
    expect((await request(app).put('/api/notify/settings').set('X-Service-Token', 'stack').send({ ops_recipients: ['nope'] })).status).toBe(422);
  });

  it('writes what the stack reports in the company’s language, and anyone else’s alert as it came', async () => {
    await speakAtHome('de');
    await request(app).put('/api/notify/settings').set('X-Service-Token', 'stack').send({ ops_recipients: ['ops@acme.test'] });
    const alert = (summary: string, description: string, status = 'firing') => ({ status, labels: { alertname: summary, instance: 'http://invoicing:3004/api/ready' }, annotations: { summary, description }, startsAt: '2026-11-09T01:55:00Z', fingerprint: summary });
    await request(app).post('/api/alerts/alertmanager').set('Authorization', 'Bearer stack').send({
      alerts: [
        alert('http://invoicing:3004/api/ready is not ready', '/api/ready did not answer 200. A module or service is down, or its schema migrations have not finished.'),
        alert('Less than 5 % free on /srv', 'The databases stop writing when it is full. Make room now.', 'resolved'),
        alert('The coffee machine is empty', 'Refill it.'),
      ],
    });
    await request(app).post('/api/ops/events').set('X-Service-Token', 'stack').send({ kind: 'backup-failed', title: 'Nightly backup failed', detail: 'ps07', key: 'b1' }).expect(201);
    expect(db.prepare('SELECT title, detail FROM notify_events ORDER BY id').all()).toEqual([
      { title: 'Störung: http://invoicing:3004/api/ready ist nicht bereit', detail: 'http://invoicing:3004/api/ready · /api/ready hat nicht mit 200 geantwortet. Ein Modul oder Dienst ist ausgefallen, oder seine Datenbank wird noch umgestellt.' },
      { title: 'Behoben: Weniger als 5 % frei auf /srv', detail: 'http://invoicing:3004/api/ready · Ist der Speicher voll, schreiben die Datenbanken nicht mehr. Schaffen Sie jetzt Platz.' },
      { title: 'Störung: The coffee machine is empty', detail: 'http://invoicing:3004/api/ready · Refill it.' },
      { title: 'Die nächtliche Sicherung ist fehlgeschlagen', detail: 'ps07' },
    ]);
  });
});

afterEach(() => speakAtHome('en'));
