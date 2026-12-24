import { t } from './i18n';
export { fmtDate } from './when';

/** "in 12 days" / "today" / "5 days ago" for the onboarding view. */
export function fmtRelativeDays(days: number): string {
  if (days === 0) return 'today';
  if (days > 0) return days === 1 ? 'in 1 day' : t('in {days} days', { days });
  return days === -1 ? t('1 day ago') : t('{value} days ago', { value: -days });
}
