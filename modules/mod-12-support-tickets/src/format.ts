import type { Channel, Priority, Status } from '../shared/types';
import { t } from './i18n';
export { fmtDateTime } from './when';

/** Compact human duration for SLA targets: 30 → "30m", 240 → "4h", 1920 → "32h". */
export function fmtMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  if (minutes < 60) return t('{minutes}m', { minutes });
  if (minutes % 60 === 0) return t('{hours}h', { hours });
  return t('{hours}h {minutes}m', { hours, minutes: minutes % 60 });
}

/**
 * Signed relative time from now to an ISO instant, e.g. "in 12m",
 * "3h ago". Used to render SLA due/breach distances.
 */
export function fmtRelative(iso: string, now: number = Date.now()): string {
  const deltaMin = Math.round((Date.parse(iso) - now) / 60_000);
  const abs = Math.abs(deltaMin);
  const time = abs < 60 ? t('{minutes}m', { minutes: abs }) : abs < 60 * 48 ? t('{hours}h', { hours: Math.round(abs / 60) }) : t('{days}d', { days: Math.round(abs / 1440) });
  if (deltaMin === 0) return t('now');
  return deltaMin > 0 ? t('in {time}', { time }) : t('{time} ago', { time });
}

// Status, priority and channel are data: compared, sent and stored in English.
// Only what a person reads comes from here.
const STATUS_LABELS: Record<Status, string> = { new: t('NEW'), open: t('OPEN'), pending: t('PENDING{#ticket}'), resolved: t('RESOLVED'), closed: t('CLOSED') };
const STATUS_WORDS: Record<Status, string> = { new: t('new'), open: t('open'), pending: t('pending'), resolved: t('resolved'), closed: t('closed') };
const PRIORITY_LABELS: Record<Priority, string> = { low: t('LOW{#priority}'), normal: t('NORMAL'), high: t('HIGH'), urgent: t('URGENT') };
const CHANNEL_LABELS: Record<Channel, string> = { web: t('WEB'), email: t('EMAIL'), agent: t('AGENT{#support}') };
const CHANNEL_WORDS: Record<Channel, string> = { web: t('web'), email: t('email'), agent: t('agent{#support}') };

/** In capitals, as on a badge or a button. */
export const statusLabel = (status: Status): string => STATUS_LABELS[status];
/** Within a sentence. */
export const statusWord = (status: Status): string => STATUS_WORDS[status];
export const priorityLabel = (priority: Priority): string => PRIORITY_LABELS[priority];
export const channelLabel = (channel: Channel): string => CHANNEL_LABELS[channel];
export const channelWord = (channel: Channel): string => CHANNEL_WORDS[channel];

/** What an erasure left in place of somebody's words; everything else is as it was written. */
export const orErased = (text: string): string => (text === '(erased)' ? t('(erased)') : text);

const SLA_LABELS: Record<string, string> = {
  met: t('MET'),
  breached: t('BREACHED'),
  at_risk: t('AT RISK'),
  pending: t('PENDING{#SLA}'),
  paused: t('PAUSED'),
};

export function slaLabel(state: string): string {
  return SLA_LABELS[state] ?? state.toUpperCase();
}
