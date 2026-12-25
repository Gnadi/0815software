import type { Priority, SlaLeg, Status } from '../../shared/types';
import { priorityLabel, slaLabel, statusLabel } from '../format';

export function StatusBadge({ status }: { status: Status }) {
  return <span className={`badge mono badge--${status}`}>{statusLabel(status)}</span>;
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  return <span className={`badge mono badge--${priority}`}>{priorityLabel(priority)}</span>;
}

/** SLA leg badge — the `pending` state uses a distinct class to avoid clashing
 *  with the `pending` status colour. */
export function SlaBadge({ leg }: { leg: SlaLeg }) {
  const cls = leg.state === 'pending' ? 'pending-sla' : leg.state;
  return <span className={`badge mono badge--${cls}`}>{slaLabel(leg.state)}</span>;
}
