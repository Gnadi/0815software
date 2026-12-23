import { decimalText } from './numbers';

export { centsToInput, parseEurToCents } from './numbers';
export { fmtEur } from '../shared/money';

/** "2026-07-09 09:25" from an ISO timestamp. */
export function fmtDateTime(iso: string): string {
  return iso.replace('T', ' ').replace(/(:\d{2})?Z$/, '').slice(0, 16);
}

/** "2026-07-09" from an ISO timestamp or date. */
export function fmtDate(iso: string): string {
  return iso.slice(0, 10);
}

/** "12", "2.5" — quantities without float noise. */
export function fmtQty(n: number): string {
  return decimalText(Math.round(n * 1000) / 1000);
}
