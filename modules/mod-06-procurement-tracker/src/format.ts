import { t } from './i18n';
import { decimalText } from './numbers';

export { centsToInput, parseEurToCents } from './numbers';
export { fmtEur } from '../shared/money';
export { fmtDateTime, fmtDate } from './when';

/** "12", "2.5" — quantities without float noise. */
export function fmtQty(n: number): string {
  return decimalText(Math.round(n * 1000) / 1000);
}

/** What the server says about a field, with the line it stands on: "lines[2].quantity" is the third. */
export function lineError({ field, message }: { field: string; message: string }): string {
  const line = /^lines\[(\d+)\]/.exec(field)?.[1];
  return line === undefined ? message : t('Line {n}: {problem}', { n: Number(line) + 1, problem: message });
}
