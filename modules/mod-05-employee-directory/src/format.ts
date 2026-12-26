import { t, tn } from './i18n';
import type { EmployeeStatus, ProfileRequest } from '../shared/types';
export { fmtDate } from './when';

/** What is stored stays English; these are its words on a screen. */
export const EMPLOYEE_STATUS: Record<EmployeeStatus, string> = { active: t('ACTIVE'), offboarded: t('OFFBOARDED') };
export const REQUEST_STATUS: Record<ProfileRequest['status'], string> = {
  pending: t('PENDING'),
  approved: t('APPROVED'),
  rejected: t('REJECTED'),
  withdrawn: t('WITHDRAWN'),
};

/** "in 12 days" / "today" / "5 days ago" for the onboarding view. */
export function fmtRelativeDays(days: number): string {
  if (days === 0) return t('today');
  return days > 0 ? tn(days, 'in {n} day', 'in {n} days') : tn(-days, '{n} day ago', '{n} days ago');
}
