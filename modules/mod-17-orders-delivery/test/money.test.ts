import { describe, expect, it } from 'vitest';
import { lineNetCents } from '../shared/money.js';
import { transferLineNet } from '../shared/transfer.js';

/**
 * A line net is the exact decimal product rounded half up once — the rule of
 * the transfer an order's delivery note leaves with, so both say the same cent.
 * Floating point put both of these a cent low.
 */
describe('line nets are rounded half up on the exact amount', () => {
  it.each([
    [{ quantity: 1, unit_price_cents: 250, discount_percent: 7 }, 233],
    [{ quantity: 0.29, unit_price_cents: 50, discount_percent: 0 }, 15],
  ])('%o → %i cents', (line, expected) => {
    expect(lineNetCents(line)).toBe(expected);
    expect(transferLineNet(line)).toBe(expected);
  });
});
