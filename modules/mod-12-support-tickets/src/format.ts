import { t } from './i18n';
export { fmtDateTime } from './when';

/** Compact human duration for SLA targets: 30 → "30m", 240 → "4h", 1920 → "32h". */
export function fmtMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Signed relative time from now to an ISO instant, e.g. "in 12m",
 * "3h ago". Used to render SLA due/breach distances.
 */
export function fmtRelative(iso: string, now: number = Date.now()): string {
  const deltaMin = Math.round((Date.parse(iso) - now) / 60_000);
  const abs = Math.abs(deltaMin);
  const unit = abs < 60 ? `${abs}m` : abs < 60 * 48 ? `${Math.round(abs / 60)}h` : `${Math.round(abs / 1440)}d`;
  if (deltaMin === 0) return 'now';
  return deltaMin > 0 ? `in ${unit}` : `${unit} ago`;
}

const SLA_LABELS: Record<string, string> = {
  met: t('MET'),
  breached: t('BREACHED'),
  at_risk: t('AT RISK'),
  pending: t('PENDING'),
  paused: t('PAUSED'),
};

export function slaLabel(state: string): string {
  return SLA_LABELS[state] ?? state.toUpperCase();
}
