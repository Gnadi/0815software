import type { PoStatus, RfqStatus } from '../../shared/types';
import { t } from '../i18n';

const PO_LABELS: Record<PoStatus, string> = {
  draft: t('DRAFT'),
  submitted: t('SUBMITTED'),
  approved: t('APPROVED'),
  ordered: t('ORDERED'),
  closed: t('CLOSED'),
};

export function PoBadge({ status }: { status: PoStatus }) {
  return <span className={`badge mono badge--${status}`}>{PO_LABELS[status]}</span>;
}

const RFQ_LABELS: Record<RfqStatus, string> = {
  open: t('OPEN'),
  quoted: t('QUOTED'),
  awarded: t('AWARDED'),
  closed: t('CLOSED'),
};

export function RfqBadge({ status }: { status: RfqStatus }) {
  return <span className={`badge mono badge--${status}`}>{RFQ_LABELS[status]}</span>;
}

/** "1 2 3" tier dots: filled = approved, outlined = pending, dim = not required. */
export function TierProgress({
  required,
  approved,
}: {
  required: number[];
  approved: number[];
}) {
  if (required.length === 0) return <span className="table__id mono">—</span>;
  return (
    <span className="tiers">
      {required.map((tier) => (
        <span
          key={tier}
          className={`tiers__dot ${approved.includes(tier) ? 'is-approved' : 'is-pending'}`}
          title={approved.includes(tier) ? t('Tier {tier} approved', { tier }) : t('Tier {tier} pending', { tier })}
        >
          {tier}
        </span>
      ))}
    </span>
  );
}
