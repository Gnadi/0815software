import { LANGUAGES } from '../shared/locales';
import { language, t } from './i18n';

export {
  fmtEur,
  fmtHm,
  fmtHoursDot,
  fmtSignedHm,
  weekStartOf,
  weekEndOf,
  addDays,
  todayIso,
} from '../shared/time';
export { fmtDate } from './when';

const STATUS_LABELS: Record<string, string> = { draft: t('DRAFT'), submitted: t('SUBMITTED'), approved: t('APPROVED') };

/** Human status label for a timesheet status. */
export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.toUpperCase();
}

/** "2026-07" as the reader's language writes a day, without the day: 07.2026 in German. */
export function fmtMonth(month: string): string {
  const [y, m] = month.split('-') as [string, string];
  return LANGUAGES[language()]!.date.replace(/DD\W|\WDD$/, '').replace('YYYY', y).replace('MM', m);
}

/** Whole and half days: "25", "2.5" — 2,5 in German. */
export const fmtDays = (days: number): string => days.toLocaleString(language(), { maximumFractionDigits: 1 });

/**
 * Hours typed by a person — "38,5", "38.5" or "38:30" — as whole minutes, or
 * null when it is not a number of hours. Signed, for corrections ("-2:15").
 */
export function parseHours(text: string): number | null {
  const typed = text.trim();
  const hm = /^(-?)(\d+):([0-5]\d)$/.exec(typed);
  if (hm) return (hm[1] ? -1 : 1) * (Number(hm[2]) * 60 + Number(hm[3]));
  if (!/^-?\d+(?:[.,]\d+)?$/.test(typed)) return null;
  return Math.round(Number(typed.replace(',', '.')) * 60);
}

/**
 * A duration typed into the day sheet, in whole minutes: "1:30", "90m", "2h",
 * "1,5" — and a bare whole number means minutes ("90"). With a decimal
 * separator it is always hours, "8,0" included: a person who writes the ",0"
 * does not mean eight minutes. Null when it is empty or not a duration; the
 * sheet shows the duration it understood.
 */
export function parseDuration(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  let minutes: number | null;
  if (/^\d+$/.test(s)) minutes = Number(s);
  else if (/^\d+\s*m(in)?$/.test(s)) minutes = parseInt(s, 10);
  else minutes = parseHours(s.replace(/\s*h$/, ''));
  return minutes !== null && minutes > 0 ? minutes : null;
}
