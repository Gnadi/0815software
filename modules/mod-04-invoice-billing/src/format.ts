import { decimalText } from './numbers';

export { centsToInput, parseEurToCents } from './numbers';
export { fmtEur } from '../shared/money';
export { fmtDateTime, fmtDate, localDate } from './when';

/** "12", "2.5" — quantities without float noise. */
export function fmtQty(n: number): string {
  // Four decimals, as the e-invoice states the quantity — three hid one.
  return decimalText(Math.round(n * 10_000) / 10_000);
}
