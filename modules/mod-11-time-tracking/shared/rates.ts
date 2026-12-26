/**
 * What an hour on a project costs, by date.
 *
 * A new rate holds from a day on. Hours already worked keep the rate they were
 * worked at — otherwise raising a rate in June re-prices the approved weeks of
 * January and every export of them.
 */
export interface ProjectRate {
  /** First day it holds; null: from the beginning. */
  valid_from: string | null;
  rate_cents: number;
  /** Who set it; null for the rate the project was created with. */
  actor: string | null;
}

/** The rate in force on `date`, from a history oldest first (a later row for the same day replaces the earlier). */
export function rateOn(rates: readonly ProjectRate[], date: string): number {
  let cents = 0;
  for (const r of rates) if (r.valid_from === null || r.valid_from <= date) cents = r.rate_cents;
  return cents;
}
