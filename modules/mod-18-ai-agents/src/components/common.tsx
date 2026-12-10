import { eventLabel } from '../../shared/events';
import type { RunFile, RunStatus, Schedule } from '../../shared/types';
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

/**
 * What a run's browser downloaded. Links that save, never open here: the
 * server sends them as attachments (server/run-files.ts).
 */
export function Attachments({ files, base }: { files: readonly RunFile[] | undefined; base: string }) {
  if (!files || files.length === 0) return null;
  const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  return (
    <>
      <h2 className="section-title mono">ANHÄNGE</h2>
      <p className="field__hint">Vom Browser des Agenten heruntergeladen, nachdem du zugestimmt hast. Geprüft auf Dateiart und Größe — öffne sie trotzdem nur, wenn du die Quelle kennst.</p>
      <ul className="attachments">
        {files.map((f) => (
          <li key={f.id}>
            <a href={`${base}/files/${f.id}`} download={f.name} rel="noopener">
              {f.name}
            </a>{' '}
            <span className="mono field__hint">
              {size(f.size)} · SHA-256 {f.sha256.slice(0, 12)}…
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
