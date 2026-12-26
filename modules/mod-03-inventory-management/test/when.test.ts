import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fmtDate, fmtDateTime, fmtTime } from '../src/when';

/** What a person in Vienna reads (src/when.ts, the same file in every module). */
describe('moments on the screen', () => {
  const zone = process.env.TZ;
  beforeAll(() => void (process.env.TZ = 'Europe/Vienna'));
  afterAll(() => void (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));

  it('are in the viewer’s own time, also over midnight and the clock change', () => {
    expect(fmtDateTime('2026-06-30T22:30:00.000Z')).toBe('2026-07-01 00:30');
    expect(fmtDate('2026-06-30T22:30:00.000Z')).toBe('2026-07-01');
    expect(fmtTime('2026-01-15T08:00:00Z')).toBe('09:00');
  });

  it('leave a plain date, and a time without a zone, as they are', () => {
    expect(fmtDate('2026-07-09')).toBe('2026-07-09');
    expect(fmtDateTime('2026-07-09T09:25:41')).toBe('2026-07-09 09:25');
    expect([fmtDate(null), fmtDateTime(undefined)]).toEqual(['—', '—']);
  });
});
