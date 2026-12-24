import { fmtEur, type ShippingRate } from '../shared/money';

export { centsToInput, parseEurToCents } from './numbers';
export { fmtEur };

/** "2026-07-09 09:25" from an ISO timestamp. */
export function fmtDateTime(iso: string): string {
  return iso.replace('T', ' ').replace(/(:\d{2})?Z$/, '').slice(0, 16);
}

/** "Desk Pad A2" → "DP" — monogram initials for the SVG placeholder mark. */
export function monogram(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

/** What shipping adds to a price, to stand beside it (§ 6 Abs. 1 Nr. 2 PAngV); '' where the shop adds nothing. */
export function shippingHint(rate: ShippingRate): string {
  if (rate.shipping_cents === 0) return '';
  const free = rate.free_shipping_from_cents;
  return `plus ${fmtEur(rate.shipping_cents)} shipping${free === null ? '' : `, free from ${fmtEur(free)}`}`;
}
