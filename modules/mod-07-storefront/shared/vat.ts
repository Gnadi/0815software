/**
 * The VAT rates a line may carry, and the arithmetic on them. Identical in
 * every module that quotes, sells, delivers or bills (MOD-04, 07, 13, 17;
 * deploy/test/vat.test.ts): an offer whose rate the invoice cannot take is a
 * dead end the customer only finds out about after accepting it.
 *
 * Austria: 20 %, 13 % and 10 % (§ 10 Abs. 1-3 UStG), and since 1 July 2026
 * 4.9 % on certain staple foods (§ 10 Abs. 1a UStG, BGBl. I Nr. 37/2026,
 * Anlage 3). Germany: 19 % and 7 % (§ 12 UStG).
 */
export const VAT_RATES = [0, 4.9, 7, 10, 13, 19, 20] as const;
export type VatRate = (typeof VAT_RATES)[number];

/** The first day a supply can be taxed at 4.9 %. */
export const AT_FOOD_RATE = { rate: 4.9, from: '2026-07-01' } as const;

/** The rates a seller established in `country` charges domestically; all of them where that is not known. */
export function vatRatesFor(country: string | null): readonly number[] {
  if (country === 'DE') return [0, 7, 19];
  if (country === 'AT') return [0, 4.9, 10, 13, 20];
  return VAT_RATES;
}

/** What a new line starts with. */
export function standardVatRate(country: string | null): number {
  return Math.max(...vatRatesFor(country));
}

/** The country a VAT id was issued in: "ATU12345678" → "AT". */
export function countryOfVatId(vatId: string | null | undefined): string | null {
  return /^\s*([A-Za-z]{2})/.exec(vatId ?? '')?.[1]?.toUpperCase() ?? null;
}

/** Hundredths of a percent, so that 4.9 % is an integer like every other rate. */
const basisPoints = (rate: number): number => Math.round(rate * 100);

/**
 * VAT on a net base, in cents, half up. In integers: 4.9 has no exact binary
 * form, and a base whose tax ends in exactly half a cent (500 cents, 24.5)
 * must not depend on which side of it the double fell.
 */
export function vatOnNet(baseCents: number, rate: number): number {
  return Math.round((baseCents * basisPoints(rate)) / 10_000);
}

/** The net part of a gross amount, in cents, half up. */
export function netOfGross(grossCents: number, rate: number): number {
  return Math.round((grossCents * 10_000) / (10_000 + basisPoints(rate)));
}

/** "4,9" — with the decimal comma the amounts beside it have. */
export function fmtRate(rate: number): string {
  return String(rate).replace('.', ',');
}
