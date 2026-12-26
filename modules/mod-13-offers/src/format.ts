import { decimalText } from './numbers';

export { centsToInput, parseEurToCents } from './numbers';
export { fmtEur } from '../shared/money';
export { fmtDateTime, fmtDate } from './when';

/** "12", "2.5" — quantities without float noise. */
export function fmtQty(n: number): string {
  return decimalText(Math.round(n * 1000) / 1000);
}
