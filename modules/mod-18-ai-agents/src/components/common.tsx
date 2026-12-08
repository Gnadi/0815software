import { eventLabel } from '../../shared/events';
import type { RunStatus, Schedule } from '../../shared/types';
import { ApiError } from '../api';

/** Shared bits of the MOD-18 screens. */

export type Guard = (action: () => Promise<unknown>) => Promise<boolean>;

/** Run an action; a lost session goes to the login, anything else to the screen's error line. */
export function makeGuard(onAuthLost: () => void, setError: (message: string) => void, after?: () => Promise<void>): Guard {
  return async (action) => {
    setError('');
    try {
      await action();
      if (after) await after();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => `${d.field}: ${d.message}`)].join(' · ') : 'Etwas ist schiefgegangen');
      return false;
    }
  };
}

export function describeSchedule(s: Schedule): string {
  if (s.kind === 'manual') return 'Nur von Hand';
  if (s.kind === 'once') return `Einmal am ${when(s.at)}`;
  if (s.kind === 'event') return `Bei Ereignis · ${eventLabel(s.module, s.action)}`;
  return s.cron;
}

export function when(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('de-AT', { dateStyle: 'short', timeStyle: 'short' });
}

export function cents(n: number): string {
  return `${(n / 100).toLocaleString('de-AT', { style: 'currency', currency: 'EUR' })}`;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: 'WARTET',
  running: 'LÄUFT',
  paused: 'PAUSIERT',
  succeeded: 'FERTIG',
  failed: 'FEHLER',
  cancelled: 'ABGEBROCHEN',
};

export function StatusBadge({ status }: { status: RunStatus }) {
  return <span className={`badge badge--run-${status} mono`}>{STATUS_LABEL[status]}</span>;
}

export function Head({ eyebrow, title, children }: { eyebrow: string; title: string; children?: React.ReactNode }) {
  return (
    <header className="resource__head">
      <div>
        <div className="resource__eyebrow mono">MOD-18 · {eyebrow}</div>
        <h1 className="resource__title">{title}</h1>
      </div>
      {children && <div className="resource__actions">{children}</div>}
    </header>
  );
}
