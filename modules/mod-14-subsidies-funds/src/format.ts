import type { ApplicationStatus, ProgramStatus } from '../shared/types';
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
  if (deltaDay === 0) return t('today');
  return deltaDay > 0 ? t('in {days}d', { days: deltaDay }) : t('{days}d ago', { days: Math.abs(deltaDay) });
}

/** The words for what the API sends and takes: `status` itself stays as it is stored. */
const STATUS_LABELS: Record<ApplicationStatus | ProgramStatus, string> = {
  draft: t('DRAFT'),
  submitted: t('SUBMITTED'),
  under_review: t('UNDER REVIEW'),
  approved: t('APPROVED'),
  rejected: t('REJECTED'),
  withdrawn: t('WITHDRAWN'),
  open: t('OPEN'),
  closed: t('CLOSED{#program}'),
};

export function statusLabel(status: ApplicationStatus | ProgramStatus): string {
  return STATUS_LABELS[status];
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
