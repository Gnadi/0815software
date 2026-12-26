import type { OrderStatus } from '../../shared/types';
import { t } from '../i18n';

/** A status in words; the word itself stays what is stored, compared and sent. */
export const STATUS_LABELS: Record<OrderStatus, string> = {
  placed: t('PLACED'),
  confirmed: t('CONFIRMED'),
  shipped: t('SHIPPED'),
  delivered: t('DELIVERED'),
  cancelled: t('CANCELLED'),
};

export function StatusBadge({ status }: { status: OrderStatus }) {
  return <span className={`badge mono badge--${status}`}>{STATUS_LABELS[status]}</span>;
}
