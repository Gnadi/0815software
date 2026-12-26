import { LANGUAGES } from '../shared/locales';
import { language } from './i18n';

/**
 * Moments and days as a person reads them: in their own time zone (copy-in).
 *
 * Timestamps are stored in UTC. Shown as they are, a ticket of ten o'clock read
 * eight, and an invoice cancelled at 00:30 read as cancelled the day before.
 */

const pad = (n: number): string => String(n).padStart(2, '0');

/** "2026-07-09": the day `date` falls on in the viewer's time zone. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "2026-07-09" as the reader's language writes a day: 09.07.2026 in German. */
function written(day: string): string {
  const [, y, m, d] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(day) ?? [];
  return y === undefined ? day : LANGUAGES[language()]!.date.replace('YYYY', y).replace('MM', m!).replace('DD', d!);
}

/** The instant of an ISO timestamp, or null for a plain date, which has no time zone. */
function instantOf(iso: string): Date | null {
  if (!iso.includes('T')) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "09:25" from an ISO timestamp. */
export function fmtTime(iso: string): string {
  const date = instantOf(iso);
  return date === null ? '' : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "2026-07-09 09:25" from an ISO timestamp; '—' for none. */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = instantOf(iso);
  return date === null ? iso.slice(0, 16) : `${written(localDate(date))} ${fmtTime(iso)}`;
}

/** To be read, not computed with: `localDate` gives the day for a field or a query.
 *  "2026-07-09" from an ISO timestamp, or from a date as it is; '—' for none. */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = instantOf(iso);
  return written(date === null ? iso.slice(0, 10) : localDate(date));
}
