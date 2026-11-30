/**
 * Deadline policy — THE one place the at-risk window lives, plus the pure
 * functions that turn a due date + "now" into a verdict.
 *
 * DERIVED, NEVER STORED. Neither a program's application deadline nor a
 * reporting obligation carries an "overdue" flag. Given a due date (a
 * YYYY-MM-DD calendar day), the done flag, and the wall-clock "now", these
 * functions compute the state fresh on every read.
 *
 * INJECT "now". Nothing here reads the real clock — the caller passes
 * `nowMs` (see server/app.ts and the tests), which is what makes the
 * overdue/upcoming logic testable against fixed inputs in both directions.
 *
 * A due date is treated as the END of its calendar day in the business time
 * zone (server/business-date.ts), not in UTC: an obligation due today is not
 * overdue until today is over where the office is — and is, once it is.
 */
import type { DeadlineState, ObligationState } from '../shared/types.js';
import { businessTimeZone, utcOffsetMinutes } from './business-date.js';

const DAY_MS = 86_400_000;

/**
 * A deadline is "at risk" once it is within this many days of falling due
 * (and not yet overdue). Powers the deadlines dashboard buckets.
 */
export const AT_RISK_DAYS = 30;

/** Epoch millis for the END (last second) of a YYYY-MM-DD day in the business time zone. */
export function dueEndMs(dueDate: string): number {
  const nextMidnightUtc = Date.parse(`${dueDate}T00:00:00Z`) + DAY_MS;
  // The wall clock reads 00:00 the next day at UTC midnight minus the
  // offset; asked twice, so a clock change near midnight is read at the
  // right side of it.
  const guess = nextMidnightUtc - utcOffsetMinutes(businessTimeZone(), new Date(nextMidnightUtc)) * 60_000;
  return nextMidnightUtc - utcOffsetMinutes(businessTimeZone(), new Date(guess)) * 60_000 - 1000;
}

/**
 * Verdict for a bare calendar deadline (a program's application deadline,
 * or an obligation that is not yet done):
 *   overdue   now is past the end of the due day
 *   at_risk   not overdue, but within `atRiskDays` of the due day
 *   upcoming  comfortably before the due day
 */
export function deadlineState(
  dueDate: string,
  nowMs: number,
  atRiskDays: number = AT_RISK_DAYS,
): DeadlineState {
  const end = dueEndMs(dueDate);
  if (nowMs > end) return 'overdue';
  if (nowMs >= end - atRiskDays * DAY_MS) return 'at_risk';
  return 'upcoming';
}

/**
 * Verdict for a reporting obligation. A fulfilled obligation is `done`
 * regardless of its date; otherwise it folds to the same overdue/at_risk/
 * upcoming verdict as any deadline.
 */
export function obligationState(
  dueDate: string,
  done: boolean,
  nowMs: number,
  atRiskDays: number = AT_RISK_DAYS,
): ObligationState {
  if (done) return 'done';
  return deadlineState(dueDate, nowMs, atRiskDays);
}
