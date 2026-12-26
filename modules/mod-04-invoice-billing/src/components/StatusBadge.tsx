import type { InvoiceStatus, PaymentStatus } from '../../shared/types';
import { t } from '../i18n';

const LABELS: Record<InvoiceStatus, string> = {
  draft: t('DRAFT'),
  sent: t('SENT'),
  paid: t('PAID'),
  cancelled: t('CANCELLED'),
};

export function StatusBadge({ status, overdue }: { status: InvoiceStatus; overdue?: boolean }) {
  return (
    <>
      <span className={`badge mono badge--${status}`}>{LABELS[status]}</span>
      {overdue && <span className="badge mono badge--overdue">{t('OVERDUE')}</span>}
    </>
  );
}

const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  unpaid: t('UNPAID'),
  partially_paid: t('PARTIAL'),
  paid: t('PAID'),
};

export function PaymentBadge({ status }: { status: PaymentStatus }) {
  return <span className={`badge mono pay--${status}`}>{PAYMENT_LABELS[status]}</span>;
}
