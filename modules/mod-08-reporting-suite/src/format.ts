import { language } from './i18n';

export { fmtDateTime as ts } from './when';

/**
 * A figure as the reader writes it: "1,234" is a thousand in English and
 * little more than one in German.
 */
export const whole = (value: number): string => value.toLocaleString(language());

/** Render a cell value from a query/pivot result for display. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? whole(value) : value.toLocaleString(language(), { useGrouping: false, maximumFractionDigits: 20 });
  }
  return String(value);
}

/** Render a nullable pivot number, blank for empty cells. */
export function pivotCell(value: number | null): string {
  if (value === null) return '';
  return whole(Number.isInteger(value) ? value : Math.round(value * 100) / 100);
}

/**
 * Today on the viewer's own calendar, "YYYY-MM-DD" — what a fixed-date field
 * starts at. Never `toISOString()`, the UTC day: at 00:30 in Vienna that is
 * still yesterday.
 */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
