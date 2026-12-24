import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import { collectInbox } from '../server/inbox-rules.js';
import { readTimerSettings, writeTimerSettings } from '../server/timer.js';
import { createEmployee, createEntry, createProject, todayIso } from '../server/tracking.js';
import { todayIso as screenToday } from '../shared/time.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: the day sheet opened on yesterday and hours were
 * booked on yesterday's sheet.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const TZ = process.env.TZ;

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

/** 00:30 on 2 Jan in Vienna, 23:30 on 1 Jan in UTC. */
const pastMidnightInVienna = (iso = '2026-01-01T23:30:00Z') => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  setBusinessTimeZone('Europe/Vienna');
};

describe('the business date', () => {
  it('opens the day sheet on today in the business time zone', async () => {
    pastMidnightInVienna();
    const db = openDb(':memory:');
    const anna = createEmployee(db, { name: 'Anna', email: 'anna@example.com' });
    const app = createApp({ db, auth });
    const cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('anna@example.com', 'edit')}`;

    expect(todayIso()).toBe('2026-01-02');
    const day = (await request(app).get(`/api/day?employee_id=${anna}`).set('Cookie', cookie).expect(200)).body;
    expect(day).toMatchObject({ date: '2026-01-02', week_start: '2025-12-29' });
  });

  it('is the zone saved in Settings once there is one, so a typed entry and a timer agree on the day', () => {
    pastMidnightInVienna();
    const db = openDb(':memory:');
    expect(readTimerSettings(db).timezone).toBe('Europe/Vienna');
    writeTimerSettings(db, { ...readTimerSettings(db), timezone: 'America/New_York' }, 'office@example.com');
    expect(todayIso()).toBe('2026-01-01'); // 18:30 in New York
  });

  it('counts "last week" in the inbox from Monday in the business time zone', () => {
    // Monday 5 Jan, 00:30 in Vienna — Sunday 4 Jan in UTC, whose last week began on 22 Dec.
    pastMidnightInVienna('2026-01-04T23:30:00Z');
    const db = openDb(':memory:');
    const anna = createEmployee(db, { name: 'Anna', email: 'anna@example.com' });
    const project = createProject(db, { name: 'Website', client: 'ACME', billableDefault: true, rateCents: 9000, active: true });
    createEntry(db, { employeeId: anna, projectId: project, taskId: null, entryDate: '2026-01-02', minutes: 60, billable: null, note: null }, 'ada@example');
    expect(collectInbox(db, 'anna@example.com', 'edit', Date.now()).items.map((i) => i.id)).toEqual(['my-week-2025-12-29']);
  });

  it('defaults the screens to the viewer\'s own calendar day, not the UTC one', () => {
    process.env.TZ = 'Europe/Vienna';
    expect(screenToday(new Date('2026-01-01T23:30:00Z'))).toBe('2026-01-02');
    process.env.TZ = 'UTC';
    expect(screenToday(new Date('2026-01-01T23:30:00Z'))).toBe('2026-01-01');
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
