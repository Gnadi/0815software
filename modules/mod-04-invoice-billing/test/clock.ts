import { afterEach, beforeEach, vi } from 'vitest';

/**
 * The day the tests of a file happen on. Their invoices carry fixed dates, and
 * an issue date more than a year back is asked about first
 * (`confirm_backdated`): without a day of their own these suites would start to
 * fail as the calendar moves on. Only Date stands still; SQLite's `now` does not.
 */
export function itIs(day: string): void {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T12:00:00Z`) }));
  afterEach(() => void vi.useRealTimers());
}
