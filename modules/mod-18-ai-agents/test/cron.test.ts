import { describe, expect, it } from 'vitest';
import { CronError, latestDue, nextAfter, parseCron } from '../server/cron.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe('cron', () => {
  it('fires at the wall-clock time of its zone, across the change to summer time', () => {
    const weekdays = parseCron('CRON_TZ=Europe/Vienna 45 7 * * 1-5');
    // Friday 27 March 2026 is still winter time (UTC+1)…
    expect(iso(nextAfter(weekdays, at('2026-03-27T00:00:00Z')))).toBe('2026-03-27T06:45:00.000Z');
    // …the Monday after the change (29 March) is summer time (UTC+2).
    expect(iso(nextAfter(weekdays, at('2026-03-27T07:00:00Z')))).toBe('2026-03-30T05:45:00.000Z');
  });

  it('skips a local time that does not exist and fires once at one that happens twice', () => {
    const half2 = parseCron('CRON_TZ=Europe/Vienna 30 2 * * *');
    // 29 March 2026: 02:00 jumps to 03:00 — no 02:30 that day.
    expect(iso(nextAfter(half2, at('2026-03-28T02:00:00Z')))).toBe('2026-03-30T00:30:00.000Z');
    // 25 October 2026: 02:30 happens twice; the first one runs, the second does not.
    const first = nextAfter(half2, at('2026-10-24T23:00:00Z'));
    expect(iso(first)).toBe('2026-10-25T00:30:00.000Z');
    expect(iso(nextAfter(half2, first!))).toBe('2026-10-26T01:30:00.000Z');
  });

  it('is UTC without a zone, and takes days of month OR weekdays like cron does', () => {
    expect(iso(nextAfter(parseCron('0 8 5 * *'), at('2026-12-07T00:00:00Z')))).toBe('2027-01-05T08:00:00.000Z');
    // The 1st, or any Monday — whichever comes first.
    expect(iso(nextAfter(parseCron('0 8 1 * 1'), at('2026-12-02T00:00:00Z')))).toBe('2026-12-07T08:00:00.000Z');
  });

  it('makes up a missed run once, not once per missed slot', () => {
    const daily = parseCron('0 6 * * *');
    expect(iso(latestDue(daily, at('2026-12-01T07:00:00Z'), at('2026-12-07T07:00:00Z')))).toBe('2026-12-07T06:00:00.000Z');
    expect(latestDue(daily, at('2026-12-07T06:00:00Z'), at('2026-12-07T07:00:00Z'))).toBeNull();
  });

  it('refuses what it cannot read', () => {
    for (const bad of ['', '* * * *', '61 * * * *', 'CRON_TZ=Mars/Olympus 0 8 * * *', '0 8 * * 8', '*/0 * * * *']) {
      expect(() => parseCron(bad), bad).toThrow(CronError);
    }
    expect(nextAfter(parseCron('0 0 30 2 *'), Date.now())).toBeNull();
  });
});
