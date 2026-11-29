import { describe, expect, it } from 'vitest';
import { computeTotals, lineGrossCents, lineNetCents } from '../shared/money.js';
import { transferLineNet } from '../shared/transfer.js';

/**
 * A line net is the exact decimal product rounded half up once. Floating point
 * rounded the first two a cent low; the offer and the invoice imported from it
 * must agree on the cent, so the offer uses the transfer's own rule.
 */
describe('line nets are rounded half up on the exact amount', () => {
  it.each([
    [{ quantity: 1, unit_price_cents: 250, vat_rate: 20, discount_percent: 7 }, 233],
    [{ quantity: 0.29, unit_price_cents: 50, vat_rate: 20 }, 15],
    [{ quantity: 3, unit_price_cents: 333, vat_rate: 20, discount_percent: 12.5 }, 874],
    // Past the exact range of a double as one product; still exact.
    [{ quantity: 1_000_000, unit_price_cents: 99_999_999, vat_rate: 20, discount_percent: 0.01 }, 99_989_999_000_100],
  ])('%o → %i cents', (line, expected) => {
    expect(lineNetCents(line)).toBe(expected);
    expect(transferLineNet(line)).toBe(expected);
  });

  it('rounds the undiscounted amount the same way', () => {
    expect(lineGrossCents({ quantity: 0.29, unit_price_cents: 50, vat_rate: 20 })).toBe(15);
    const totals = computeTotals([{ quantity: 1, unit_price_cents: 250, vat_rate: 20, discount_percent: 7 }]);
    expect(totals).toMatchObject({ gross_before_discount_cents: 250, discount_cents: 17, net_cents: 233 });
  });
});
