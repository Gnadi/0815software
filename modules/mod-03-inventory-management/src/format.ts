import { decimalText } from './numbers';
export { fmtDateTime, fmtDate } from './when';

/** "12", "12.5", "+12", "-3.25" — quantities without float noise. */
export function fmtQty(n: number, signed = false): string {
  const rounded = Math.round(n * 1000) / 1000;
  const str = decimalText(rounded);
  return signed && rounded > 0 ? `+${str}` : str;
}

