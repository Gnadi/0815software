import type { OfferStatus } from '../../shared/types';
import { t } from '../i18n';

const LABELS: Record<OfferStatus, string> = {
  draft: t('DRAFT'),
  sent: t('SENT'),
  accepted: t('ACCEPTED'),
  rejected: t('REJECTED'),
  withdrawn: t('WITHDRAWN'),
  superseded: t('SUPERSEDED'),
  expired: t('EXPIRED'),
};

export function StatusBadge({ status }: { status: OfferStatus }) {
  return <span className={`badge mono badge--${status}`}>{LABELS[status]}</span>;
}
