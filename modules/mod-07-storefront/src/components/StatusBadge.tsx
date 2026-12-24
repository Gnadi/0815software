import type { OrderStatus, PaymentStatus } from '../../shared/types';
import { t } from '../i18n';

const LABELS: Record<OrderStatus, string> = {
  placed: t('PLACED'),
  confirmed: t('CONFIRMED'),
  shipped: t('SHIPPED'),
  delivered: t('DELIVERED'),
  cancelled: t('CANCELLED'),
};

export function StatusBadge({ status }: { status: OrderStatus }) {
  return <span className={`badge mono badge--${status}`}>{LABELS[status]}</span>;
}

const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  unpaid: t('UNPAID'),
  paid: t('PAID'),
  refunded: t('REFUNDED'),
};

export function PaymentBadge({ status, refunded = 0 }: { status: PaymentStatus; refunded?: number }) {
  return <span className={`badge mono pay--${status}`}>{PAYMENT_LABELS[status]}{refunded > 0 && ' · PARTLY REFUNDED'}</span>;
}
