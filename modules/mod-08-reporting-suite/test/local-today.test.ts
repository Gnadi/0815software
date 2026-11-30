import { afterEach, describe, expect, it } from 'vitest';
import { localToday } from '../src/format.js';

/**
 * A fixed-date parameter starts at the viewer's own today, not the UTC day:
 * at 00:30 in Vienna on 2 Jan, UTC still has 1 Jan. (The server resolves
 * relative dates in the zone saved in Settings — server/params.ts.)
 */

const TZ = process.env.TZ;
afterEach(() => {
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

describe('the date a fixed-date parameter starts at', () => {
  it("is the viewer's calendar day, not the UTC one", () => {
    process.env.TZ = 'Europe/Vienna';
    expect(localToday(new Date('2026-01-01T23:30:00Z'))).toBe('2026-01-02');
    process.env.TZ = 'UTC';
    expect(localToday(new Date('2026-01-01T23:30:00Z'))).toBe('2026-01-01');
  });
});
