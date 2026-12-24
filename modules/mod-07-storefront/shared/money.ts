/**
 * Money math — THE core correctness property of this module.
 *
 * All amounts are integer cents; euros only ever exist at the rendering
 * edge. This is a consumer-facing shop, so a product's price is the
 * GROSS sticker price (VAT included) — what the customer pays. VAT is
 * extracted per rate from the gross tax base, the Austrian/German B2C
 * convention.
 *
 * Totals are never stored: they are recomputed from the (snapshotted)
 * order lines by this one function, which the server, the client (cart
 * preview) and the tests all share — so the numbers on screen, in the
 * API and in the CSV export cannot disagree or drift.
 *
 * Rounding rules:
 *   - line gross = quantity × unit_price_cents   (integer × integer — exact)
 *   - per rate:  gross base = sum of line grosses at that rate
 *                net        = round(gross base × 100 / (100 + rate))
 *                VAT        = gross base − net
 *                → VAT is computed once per rate on the tax base, not per line
 *   - shipping:  gross like everything else, and an ancillary supply that
 *                shares the tax of the goods (UStAE 3.10 Abs. 5; in Austria
 *                too, WKO "Ermäßigte Umsatzsteuersätze"). With goods at several
 *                rates it is spread over them in proportion to their value —
 *                the usual way, not a statutory one — to the cent, BEFORE the
 *                VAT is extracted
 *   - order:     gross = Σ gross bases, vat = Σ VAT, net = gross − vat
 * round() is half-away-from-zero on non-negative inputs (Math.round).
 */

import { netOfGross } from './vat.js';

export interface LineAmounts {
  quantity: number;
  /** Gross (VAT-inclusive) unit price in cents. */
  unit_price_cents: number;
  vat_rate: number;
}

export interface Totals {
  net_cents: number;
  vat_cents: number;
  gross_cents: number;
  /** Gross shipping costs, contained in all of the above. */
  shipping_cents: number;
  /** Only rates that actually occur, ascending. */
  by_rate: { rate: number; gross_cents: number; net_cents: number; vat_cents: number }[];
}

/** Gross amount of a single line in cents. Quantities are integers, so this is exact. */
export function lineGrossCents(line: LineAmounts): number {
  return line.quantity * line.unit_price_cents;
}

/**
 * Spread `cents` over the rates in proportion to the goods at each — by net or
 * by gross value comes to the same. Largest remainder, so the parts add up; a
 * cent that could go either way goes to the higher rate.
 */
function spread(cents: number, grossByRate: Map<number, number>): Map<number, number> {
  const goods = [...grossByRate.values()].reduce((a, b) => a + b, 0);
  const rates = [...grossByRate.keys()].sort((a, b) => b - a);
  // Nothing but free goods: there is no proportion to follow.
  if (goods === 0) return new Map(rates.slice(0, 1).map((rate) => [rate, cents]));
  const parts = rates.map((rate) => {
    const exact = BigInt(cents) * BigInt(grossByRate.get(rate)!);
    return { rate, cents: Number(exact / BigInt(goods)), rest: exact % BigInt(goods) };
  });
  let left = cents - parts.reduce((sum, p) => sum + p.cents, 0);
  for (const part of [...parts].sort((a, b) => (a.rest === b.rest ? 0 : a.rest > b.rest ? -1 : 1))) {
    if (left-- <= 0) break;
    part.cents += 1;
  }
  return new Map(parts.map((p) => [p.rate, p.cents]));
}

/** What a shop charges for shipping, gross: one flat amount, or nothing from a goods value on. */
export interface ShippingRate {
  shipping_cents: number;
  free_shipping_from_cents: number | null;
}

export function shippingCents(rate: ShippingRate, lines: LineAmounts[]): number {
  if (lines.length === 0) return 0;
  const goods = lines.reduce((sum, line) => sum + lineGrossCents(line), 0);
  return rate.free_shipping_from_cents !== null && goods >= rate.free_shipping_from_cents ? 0 : rate.shipping_cents;
}

/** Derive net / VAT-per-rate / gross from (cart or order) lines and the gross shipping costs. */
export function computeTotals(lines: LineAmounts[], shipping_cents = 0): Totals {
  const grossByRate = new Map<number, number>();
  for (const line of lines) {
    const gross = lineGrossCents(line);
    grossByRate.set(line.vat_rate, (grossByRate.get(line.vat_rate) ?? 0) + gross);
  }
  if (shipping_cents > 0) {
    for (const [rate, cents] of spread(shipping_cents, grossByRate)) grossByRate.set(rate, (grossByRate.get(rate) ?? 0) + cents);
  }
  const by_rate = [...grossByRate.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([rate, gross_cents]) => {
      const net_cents = netOfGross(gross_cents, rate);
      return { rate, gross_cents, net_cents, vat_cents: gross_cents - net_cents };
    });
  const gross_cents = by_rate.reduce((sum, r) => sum + r.gross_cents, 0);
  const vat_cents = by_rate.reduce((sum, r) => sum + r.vat_cents, 0);
  return { net_cents: gross_cents - vat_cents, vat_cents, gross_cents, shipping_cents, by_rate };
}

/** "1.234,56 €" from integer cents — deterministic de-AT formatting. */
export function fmtEur(cents: number): string {
  const sign = cents < 0 ? '−' : '';
  const abs = Math.abs(cents);
  const euros = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}${euros},${rest} €`;
}
