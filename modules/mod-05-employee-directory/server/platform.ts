import { AuditClient } from '@0815software/platform-clients';
import { msg } from '../shared/i18n.js';

/**
 * Optional integration with PS-07 Audit Log. When AUDIT_URL is configured,
 * key state changes are recorded on the tamper-evident trail; otherwise the
 * module runs standalone. Every call is best-effort — an audit outage never
 * fails the local operation.
 *
 * And with MOD-11 Time Tracking (TIME_TRACKING_URL), a module, not a service:
 * it is told somebody's last working day. `tellLastDay` THROWS; what becomes
 * of a report that does not arrive is server/time-tracking.ts.
 */

export interface PlatformConfig {
  auditUrl?: string;
  serviceToken?: string;
  /** Base URL of MOD-11 Time Tracking. */
  timeTrackingUrl?: string;
  /** PEER_TOKEN, for the call to MOD-11 — never sent to a service. */
  peerToken?: string;
}

/** How long MOD-11 gets to answer. */
const PEER_TIMEOUT_MS = 10_000;

/**
 * Why MOD-11 did not take a last day:
 *  - `refused`: it will not, as things stand there (`booked`: what lies after the day)
 *  - `unknown`: nobody there carries the address
 *  - `failed`: it answered, but not to this question — a wrong token, an error of its own
 *  - `unreachable`: it did not answer
 */
export class TimeTrackingError extends Error {
  constructor(
    readonly outcome: 'refused' | 'unknown' | 'failed' | 'unreachable',
    message: string,
    readonly booked: { what: 'hours' | 'leave'; last: string } | null = null,
  ) {
    super(message);
    this.name = 'TimeTrackingError';
  }
}

export interface AuditInfo {
  actor: string;
  action: string;
  resource: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
}

export interface PlatformHooks {
  audit(info: AuditInfo): Promise<void>;
  /** Absent unless MOD-11 is wired. Null: they stay after all. Throws a TimeTrackingError. */
  tellLastDay?(info: { email: string; lastDay: string | null; actor: string }): Promise<void>;
}

export const noopPlatform: PlatformHooks = {
  async audit() {
    /* standalone: nothing to do */
  },
};

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const client = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  const timeTrackingUrl = cfg.timeTrackingUrl?.replace(/\/+$/, '');
  if (!client && !timeTrackingUrl) return noopPlatform;
  return {
    ...(timeTrackingUrl ? { tellLastDay: (info) => tellLastDay(timeTrackingUrl, cfg.peerToken, info) } : {}),
    async audit(info: AuditInfo): Promise<void> {
      if (!client) return;
      try {
        await client.record(info);
      } catch (err) {
        console.warn('[mod-05] audit failed:', err);
      }
    },
  };
}

/** What MOD-11 answers besides the days it has booked, for the catalogue: HR reads it as it came. */
export const TIME_TRACKING_ANSWERS = [
  msg('{n} people in time tracking carry this address — only one may'),
  msg('Service token required'),
  msg('Validation failed'),
];

async function tellLastDay(baseUrl: string, peerToken: string | undefined, info: { email: string; lastDay: string | null; actor: string }): Promise<void> {
  let res: Response;
  let answer: { error?: unknown; matches?: unknown; booked_after?: { what?: unknown; last?: unknown } };
  try {
    res = await fetch(`${baseUrl}/api/directory/last-day`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(peerToken ? { 'X-Service-Token': peerToken } : {}) },
      // The address in the body, not in the path: paths end up in access logs.
      body: JSON.stringify({ email: info.email, last_day: info.lastDay, actor: info.actor }),
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
    });
    answer = ((await res.json().catch(() => null)) ?? {}) as typeof answer;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new TimeTrackingError('unreachable', msg(`Time tracking does not answer: ${reason}`));
  }
  if (res.ok) return;
  const message = typeof answer.error === 'string' ? answer.error : `Time tracking answered ${res.status}`;
  // A 404 of its own names the count; one from a proxy or an older version does not, and is not an answer about the person.
  if (res.status === 404 && answer.matches === 0) throw new TimeTrackingError('unknown', message);
  if (res.status !== 409 && res.status !== 422) throw new TimeTrackingError('failed', `${message} (${res.status})`);
  const { what, last } = answer.booked_after ?? {};
  throw new TimeTrackingError('refused', message, (what === 'hours' || what === 'leave') && typeof last === 'string' ? { what, last } : null);
}
