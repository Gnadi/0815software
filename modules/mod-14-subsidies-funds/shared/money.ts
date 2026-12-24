/**
 * Money math — same discipline as MOD-04: all amounts are integer cents,
 * euros only ever exist at the rendering edge. Balances are NEVER stored:
 * a program's grant ceiling and an application's eligible/requested/approved
 * amounts are the only stored money; everything derived (the funding cap, a
 * disbursement total, the remaining balance) is recomputed by these shared
 * functions, which the server, the client and the tests all import.
 *
 * No VAT handling: eligible costs and grants are treated as plain net
 * amounts (see README, out of scope).
 */

/**
 * The most an application can ask for: what the funding rate gives for the
 * eligible costs — floor(eligible_costs × funding_rate / 100) — and never more
 * than the program grants at all. Integer maths only — no floats leak into
 * cents.
 */
export function fundingCapCents(eligibleCostsCents: number, fundingRatePercent: number, maxGrantCents: number): number {
  return Math.min(Math.floor((eligibleCostsCents * fundingRatePercent) / 100), maxGrantCents);
}

/** What the rows of one award add up to. */
export interface AwardSums {
  approved_amount_cents: number | null;
  /** Reductions in force. */
  reduced_cents: number;
  /** Tranches received, without the cancelled ones. */
  received_cents: number;
  /** Money paid back to the funding body. */
  repaid_cents: number;
}

export interface AwardState {
  /** Approved less reductions; null while not approved. */
  granted: number | null;
  /** Received less repaid. */
  disbursed: number;
  remaining: number | null;
  repayable: number;
}

/**
 * Where a grant stands. A reduction lowers what is granted; money received
 * beyond that is owed back until it is repaid. So an award waits for money or
 * owes some, never both.
 */
export function awardState(sums: AwardSums): AwardState {
  const disbursed = sums.received_cents - sums.repaid_cents;
  if (sums.approved_amount_cents === null) return { granted: null, disbursed, remaining: null, repayable: 0 };
  const granted = sums.approved_amount_cents - sums.reduced_cents;
  return { granted, disbursed, remaining: Math.max(0, granted - disbursed), repayable: Math.max(0, disbursed - granted) };
}

/** "1.234,56 €" from integer cents — deterministic de-AT formatting. */
export function fmtEur(cents: number): string {
  const sign = cents < 0 ? '−' : '';
  const abs = Math.abs(cents);
  const euros = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}${euros},${rest} €`;
}
