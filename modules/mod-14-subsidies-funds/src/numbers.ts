/**
 * Numbers as people here type them. Every module that takes one carries this
 * file, held identical by `deploy/test/numbers.test.ts`.
 *
 * The screens show 1.250,00 €, so that is what gets typed back. A browser's
 * number field reads "1.000" as 1 and, under an English locale, "12,5" as 125,
 * both without a word; `Number(text.replace(',', '.'))` does the first too.
 *
 *  - A comma is the decimal separator.
 *  - Points before groups of exactly three digits are thousands: "1.000" is a
 *    thousand, "0.125" and "1234.567" are not grouped and mean a decimal.
 *  - "1,234.50" can only be the English way, and is read as such.
 *
 * Anything else is null, never a guess — and `DecimalInput` shows what was
 * understood beside the field.
 */
export function parseDecimal(raw: string): number | null {
  let t = raw.replace(/[\s\u00a0\u202f'’]/g, '').replace(/^\u2212/, '-');
  if (/^-?[1-9]\d{0,2}(\.\d{3})+(,\d*)?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^-?[1-9]\d{0,2}(,\d{3})+\.\d+$/.test(t)) t = t.replace(/,/g, '');
  else if (/^-?\d*,\d*$/.test(t)) t = t.replace(',', '.');
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  return Number(t);
}

/** An amount in euros → integer cents; null when it is none, is negative or has more than two decimals. */
export function parseEurToCents(raw: string): number | null {
  const euros = parseDecimal(raw.replace(/€|EUR/gi, ''));
  if (euros === null || euros < 0) return null;
  const cents = Math.round(euros * 100);
  return Math.abs(euros * 100 - cents) < 1e-4 ? cents : null;
}

/** A stored number → text `parseDecimal` reads back as itself: "1,125", where "1.125" would come back as a thousand. */
export function decimalText(n: number): string {
  return String(n).replace('.', ',');
}

/** Integer cents → editable text (1234 → "12,34"). */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/** The number as understood, written unmistakably: "1.000" → "1 000". */
export function readBack(n: number, minDecimals = 0): string {
  const [whole, fraction = ''] = String(Math.abs(n)).split('.');
  const decimals = fraction.padEnd(minDecimals, '0');
  return `${n < 0 ? '−' : ''}${whole!.replace(/\B(?=(\d{3})+$)/g, '\u00a0')}${decimals ? `,${decimals}` : ''}`;
}
