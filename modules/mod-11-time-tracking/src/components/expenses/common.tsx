import type { ClaimStatus } from '../../../shared/expense-types';
import type { ExpenseCategory, Vehicle } from '../../../shared/expenses';
import { t } from '../../i18n';

const STATUS_LABELS: Record<ClaimStatus, string> = { submitted: t('SUBMITTED'), approved: t('APPROVED'), rejected: t('REJECTED'), withdrawn: t('WITHDRAWN'), paid: t('PAID') };

export { parseEurToCents as parseEuro } from '../../numbers';

export const CATEGORY_LABEL: Record<ExpenseCategory, string> = {
  travel: t('Train, flight, bus'),
  accommodation: t('Hotel'),
  meals: t('Meals'),
  fuel: t('Fuel'),
  parking: t('Parking'),
  taxi: t('Taxi'),
  office: t('Office supplies'),
  hospitality: t('Hospitality (guests)'),
  other: t('Other{#kind of expense}'),
};

export const VEHICLE_LABEL: Record<Vehicle, string> = { car: t('Car'), motorbike: t('Motorbike or moped'), bicycle: t('Bicycle') };

export function ClaimBadge({ status }: { status: ClaimStatus }) {
  const cls = status === 'approved' || status === 'paid' ? 'badge--active' : status === 'submitted' ? 'badge--submitted' : 'badge--offboarded';
  return <span className={`badge ${cls}`}>{STATUS_LABELS[status]}</span>;
}

/** "2026-10-05T07:00" as "05.10. 07:00". */
export function fmtLocal(local: string): string {
  return `${local.slice(8, 10)}.${local.slice(5, 7)}. ${local.slice(11, 16)}`;
}

export const fmtKm = (tenths: number) => `${(tenths / 10).toFixed(1).replace('.', ',')} km`;

export function fmtMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')} h`;
}
