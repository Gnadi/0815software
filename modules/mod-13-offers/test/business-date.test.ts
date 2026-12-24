import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import { collectInbox } from '../server/inbox-rules.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: an offer valid until 1 Jan could still be accepted,
 * though it had expired the day before.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const seller = { name: 'Beispiel GmbH', addressLines: ['Ring 1', '1010 Wien'], vatId: 'ATU00000000', email: 'offers@example.at' };
const T = '2025-12-20T09:00:00Z';

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
});

function sentOffers() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO customers (id, name, created_at) VALUES (1, 'Kunde GmbH', ?)").run(T);
  const insert = db.prepare("INSERT INTO offers (id, number, customer_id, title, status, valid_until, sent_at, created_at) VALUES (?, ?, 1, 'Rollout', 'sent', ?, ?, ?)");
  insert.run(1, 'AN-1', '2026-01-01', T, T);
  insert.run(2, 'AN-2', '2026-01-02', T, T);
  db.prepare("INSERT INTO offer_events (offer_id, event, actor, created_at) VALUES (1, 'sent', 'ada@acme.test', ?), (2, 'sent', 'ada@acme.test', ?)").run(T, T);
  return db;
}

describe('the business date', () => {
  it('lets an offer expire at midnight in the business time zone, not at midnight UTC', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T23:30:00Z')); // 00:30 on 2 Jan in Vienna
    setBusinessTimeZone('Europe/Vienna');
    const db = sentOffers();
    const app = createApp({ db, auth, seller });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('ada@acme.test', 'edit')}`;

    expect((await request(app).get('/api/offers/1').set('Cookie', cookie).expect(200)).body.status).toBe('expired');
    await request(app).post('/api/offers/1/accept').set('Cookie', cookie).send({}).expect(409);
    await request(app).post('/api/offers/2/accept').set('Cookie', cookie).send({}).expect(200);
    // Lapsed yesterday: no longer "about to expire" in the sender's inbox.
    expect(collectInbox(db, 'ada@acme.test', 'view', Date.now()).items.map((i) => i.id)).not.toContain('AN-1');
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
