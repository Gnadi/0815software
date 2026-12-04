import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import type { OnboardingLists } from '../shared/types.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: someone starting on 2 Jan was listed as starting
 * tomorrow, and the screens' "today" was a day behind.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
});

describe('the business date', () => {
  it('counts onboarding from today in the business time zone, past midnight there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T23:30:00Z')); // 00:30 on 2 Jan in Vienna
    setBusinessTimeZone('Europe/Vienna');
    const db = openDb(':memory:');
    db.prepare("INSERT INTO departments (id, code, name, created_at) VALUES (1, 'ENG', 'Engineering', '2025-01-01T00:00:00Z')").run();
    const app = createApp({ db, auth });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('hr@example', 'manage')}`;

    await request(app)
      .post('/api/employees')
      .set('Cookie', cookie)
      .send({ name: 'Neu Starter', email: 'neu@firma.example', job_title: 'Engineer', department_id: 1, start_date: '2026-01-02' })
      .expect(201);
    expect((await request(app).get('/api/employees').set('Cookie', cookie).expect(200)).body.today).toBe('2026-01-02');
    const lists = (await request(app).get('/api/onboarding').set('Cookie', cookie).expect(200)).body as OnboardingLists;
    expect(lists.today).toBe('2026-01-02');
    expect(lists.upcoming).toEqual([]);
    expect(lists.recent.map((e) => [e.name, e.days_until_start])).toEqual([['Neu Starter', 0]]);
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
