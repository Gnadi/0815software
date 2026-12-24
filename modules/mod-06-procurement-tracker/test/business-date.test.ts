import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import type { PoDetail } from '../shared/types.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: goods received without a date were dated the day
 * before, and on New Year's night a PO was numbered in the old year.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
});

/** The clock at `iso`, the office in Vienna, and an ordered PO for 10 widgets. */
async function orderedPoAt(iso: string): Promise<{ app: Express; cookie: string; po: PoDetail }> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  setBusinessTimeZone('Europe/Vienna');
  const db = openDb(':memory:');
  const app = createApp({ db, auth });
  const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('lager@example.com', 'manage')}`;
  const post = (path: string, values: Record<string, unknown>) => request(app).post(path).set('Cookie', cookie).send(values);
  const supplier = (await post('/api/suppliers', { name: 'Widget GmbH' }).expect(201)).body.id;
  const created = (await post('/api/pos', { supplier_id: supplier, lines: [{ description: 'Widget', quantity: 10, unit: 'pc', unit_price_cents: 5000 }] }).expect(201)).body as PoDetail;
  await post(`/api/pos/${created.id}/submit`, {}).expect(200);
  const boss = `${COOKIE_NAME}=${openSessions(db, auth).create('boss@example.com', 'manage')}`;
  await request(app).post(`/api/pos/${created.id}/approvals`).set('Cookie', boss).send({ tier: 1, approver: 'Team lead' }).expect(201);
  const po = (await post(`/api/pos/${created.id}/mark-ordered`, {}).expect(200)).body as PoDetail;
  return { app, cookie, po };
}

describe('the business date', () => {
  it('dates goods received without a date on today in the business time zone', async () => {
    const { app, cookie, po } = await orderedPoAt('2026-01-01T23:30:00Z'); // 00:30 on 2 Jan in Vienna
    const after = (await request(app).post(`/api/pos/${po.id}/receipts`).set('Cookie', cookie).send({ lines: [{ po_line_id: po.lines[0]!.id, quantity: 4 }] }).expect(201)).body as PoDetail;
    expect(after.receipts[0]!.received_on).toBe('2026-01-02');
  });

  it('numbers a PO in the year of the business date, on New Year\'s night too, and exports that day', async () => {
    const { app, cookie, po } = await orderedPoAt('2026-12-31T23:30:00Z'); // 00:30 on 1 Jan 2027 in Vienna
    expect(po.number).toMatch(/^PO-2027-/);
    const csv = (await request(app).get('/api/export/pos.csv?profile=GENERIC').set('Cookie', cookie).expect(200)).text;
    expect(csv).toContain('2027-01-01');
    expect(csv).not.toContain('2026-12-31');
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
