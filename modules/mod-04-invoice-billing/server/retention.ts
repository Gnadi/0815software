/**
 * How long a trade document has to stay before the person on it may be erased.
 * The same file in every module that keeps some (deploy/test/vat.test.ts).
 *
 * GDPR Art. 17(3)(b) keeps what the law makes a business keep, and no longer:
 *   - DE: 8 years for vouchers, 6 for business letters (§ 147 Abs. 3 AO,
 *     § 257 Abs. 4 HGB, since 1 January 2025) — one row is both, so 8.
 *   - AT: 7 years (§ 132 Abs. 1 BAO, § 212 Abs. 1 UGB).
 *   - elsewhere, or when the seller's country is not known: 10, the longest
 *     of the neighbours (CH: Art. 958f OR). Too long is corrected by filling
 *     in the VAT ID; too short is not.
 * Each counts from the end of the calendar year. A running audit or lawsuit
 * extends the period, which no program can know: that is for the person who
 * presses the button.
 */
const YEARS: Record<string, number> = { DE: 8, AT: 7 };

export const retentionYears = (country: string | null): number => YEARS[country ?? ''] ?? 10;

/** The last day (YYYY-MM-DD) a record has to be kept; `last` is the date or instant of the newest thing on it. */
export function keepUntil(last: string, country: string | null): string {
  // An instant is UTC, the year is the office's: on New Year's night the later one counts.
  const year = last.length > 10 ? new Date(Date.parse(last) + 3 * 3_600_000).getUTCFullYear() : Number(last.slice(0, 4));
  return `${year + retentionYears(country)}-12-31`;
}

/** What stands where a person's data was. */
export const ERASED = '(erased)';

/** The answer to "erase me": what went, and what stays until when — null: until the matter is closed. */
export interface ErasureReport {
  erased: string[];
  kept: { ref: string; until: string | null }[];
}
