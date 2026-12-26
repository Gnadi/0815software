import type { OrderStatus, PaymentStatus } from '../../shared/types';
import { t } from '../i18n';

/** A status in words; the word itself stays what is stored, compared and sent. */
export const ORDER_LABELS: Record<OrderStatus, string> = {
  placed: t('PLACED'),
  confirmed: t('CONFIRMED'),
  shipped: t('SHIPPED'),
  delivered: t('DELIVERED'),
  cancelled: t('CANCELLED'),
};

export function StatusBadge({ status }: { status: OrderStatus }) {
  return <span className={`badge mono badge--${status}`}>{ORDER_LABELS[status]}</span>;
}

export const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  unpaid: t('UNPAID'),
  paid: t('PAID'),
  refunded: t('REFUNDED'),
};

export function PaymentBadge({ status, refunded = 0 }: { status: PaymentStatus; refunded?: number }) {
  return <span className={`badge mono pay--${status}`}>{PAYMENT_LABELS[status]}{refunded > 0 && <> · {t('PARTLY REFUNDED')}</>}</span>;
}
