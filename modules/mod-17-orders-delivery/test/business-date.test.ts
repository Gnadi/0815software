import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: a delivery note dated 2 Jan was refused as "in the
 * future", and one without a date was dated the day before.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
});

describe('the business date', () => {
  it('dates orders and delivery notes in the business time zone, past midnight there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T23:30:00Z')); // 00:30 on 2 Jan in Vienna
    setBusinessTimeZone('Europe/Vienna');
    const db = openDb(':memory:');
    const app = createApp({ db, auth });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('lager@example', 'edit')}`;

    const order = (
      await request(app)
        .post('/api/orders')
        .set('Cookie', cookie)
        .send({ customer: { name: 'Kunde GmbH' }, lines: [{ description: 'Stuhl', quantity: 3, unit_price_cents: 100, vat_rate: 20 }] })
        .expect(201)
    ).body;
    expect(order.order_date).toBe('2026-01-02');

    const line = { order_line_id: order.lines[0].id, quantity: 1 };
    const dated = await request(app).post(`/api/orders/${order.id}/delivery-notes`).set('Cookie', cookie).send({ delivered_on: '2026-01-02', lines: [line] }).expect(201);
    expect(dated.body.delivered_on).toBe('2026-01-02');
    const undated = await request(app).post(`/api/orders/${order.id}/delivery-notes`).set('Cookie', cookie).send({ lines: [line] }).expect(201);
    expect(undated.body.delivered_on).toBe('2026-01-02');
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
