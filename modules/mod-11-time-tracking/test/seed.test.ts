import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';

/**
 * The example data is dated from the day it is written, so a day off can fall
 * on any row of it. It failed for the two weeks from 2026-12-28: Christmas and
 * New Year's Day were Fridays, the day the example sick leave was put on.
 */
describe('the example data can be written on any day', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const sickDaySeededOn = (day: string): string => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T12:00:00Z`) });
    const db = openDb(':memory:');
    try {
      seed(db);
      return (db.prepare("SELECT start_date FROM leave_requests WHERE type = 'sick'").get() as { start_date: string }).start_date;
    } finally {
      db.close();
    }
  };

  it.each([
    ['an ordinary week', '2026-11-18', '2026-11-13'],
    ['Christmas on a Friday', '2026-12-28', '2026-12-24'],
    ['New Year on a Friday', '2027-01-04', '2026-12-31'],
    ['8 December on a Friday (Austria)', '2028-12-11', '2028-12-07'],
  ])('%s', (_case, today, sickDay) => {
    expect(sickDaySeededOn(today)).toBe(sickDay);
  });
});
