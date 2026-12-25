import { eventLabel } from '../../shared/events';
import type { RunFile, RunStatus, Schedule } from '../../shared/types';
import { ApiError } from '../api';
import { said, t, verbatim } from '../i18n';
import { fmtDateTime as when } from '../when';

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
      else setError(err instanceof ApiError ? [said(err.message), ...err.details.map((d) => `${d.field}: ${said(d.message)}`)].join(' · ') : t('Something went wrong'));
      return false;
    }
  };
}

export function describeSchedule(s: Schedule): string {
  if (s.kind === 'manual') return t('Only by hand');
  if (s.kind === 'once') return t('Once on {date}', { date: when(s.at) });
  if (s.kind === 'event') return t('On an event · {event}', { event: eventLabel(s.module, s.action, said) });
  return s.cron;
}

export { when };

export function cents(n: number): string {
  return `${(n / 100).toLocaleString('de-AT', { style: 'currency', currency: 'EUR' })}`;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: t('QUEUED'),
  running: t('RUNNING'),
  paused: t('PAUSED'),
  succeeded: t('DONE{#run}'),
  failed: t('FAILED'),
  cancelled: t('CANCELLED{#run}'),
};

export function StatusBadge({ status }: { status: RunStatus }) {
  return <span className={`badge badge--run-${status} mono`}>{STATUS_LABEL[status]}</span>;
}

export function Head({ eyebrow, title, children }: { eyebrow: string; title: string; children?: React.ReactNode }) {
  return (
    <header className="resource__head">
      <div>
        <div className="resource__eyebrow mono">{verbatim('MOD-18')} · {eyebrow}</div>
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
      <h2 className="section-title mono">{t('ATTACHMENTS')}</h2>
      <p className="field__hint">{t('Downloaded by the agent’s browser after you agreed. Checked for file type and size — still, open them only if you know the source.')}</p>
      <ul className="attachments">
        {files.map((f) => (
          <li key={f.id}>
            <a href={`${base}/files/${f.id}`} download={f.name} rel="noopener">
              {f.name}
            </a>{' '}
            <span className="mono field__hint">
              {t('{size} · SHA-256 {value}…', { size: size(f.size), value: f.sha256.slice(0, 12) })}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
