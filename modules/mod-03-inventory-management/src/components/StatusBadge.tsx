import type { PoStatus } from '../../shared/types';
import { t } from '../i18n';

const LABELS: Record<PoStatus, string> = {
  draft: t('DRAFT'),
  ordered: t('ORDERED'),
  partially_received: t('PARTIAL'),
  received: t('RECEIVED'),
  closed: t('CLOSED'),
};

export function StatusBadge({ status }: { status: PoStatus }) {
  return <span className={`badge mono badge--${status}`}>{LABELS[status]}</span>;
}
