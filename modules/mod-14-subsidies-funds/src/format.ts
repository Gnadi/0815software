import { t } from './i18n';
export { centsToInput, parseEurToCents as eurosToCents } from './numbers';
export { fmtEur } from '../shared/money';
export { fmtDateTime, fmtDate } from './when';

/**
 * Today on the viewer's own calendar, "YYYY-MM-DD" — the default of a date
 * field. Never `toISOString()`, the UTC day: at 00:30 in Vienna that is
 * still yesterday.
 */
export function localToday(now: number = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Signed relative distance in days from today to a YYYY-MM-DD date, e.g.
 * "in 12d", "today", "5d ago". Used to render deadline distances. Counted
 * in calendar days from the viewer's today, not from a UTC end of day.
 */
export function fmtDaysUntil(date: string, now: number = Date.now()): string {
  const deltaDay = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${localToday(now)}T00:00:00Z`)) / 86_400_000);
  if (deltaDay === 0) return 'today';
  return deltaDay > 0 ? t('in {deltaDay}d', { deltaDay }) : t('{deltaDay}d ago', { deltaDay: Math.abs(deltaDay) });
}

const OBLIGATION_LABELS: Record<string, string> = {
  done: t('DONE'),
  overdue: t('OVERDUE'),
  at_risk: t('AT RISK'),
  upcoming: t('UPCOMING'),
};

export function stateLabel(state: string): string {
  return OBLIGATION_LABELS[state] ?? state.toUpperCase();
}
