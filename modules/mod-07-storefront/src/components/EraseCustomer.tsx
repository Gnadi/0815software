import { useState } from 'react';
import { t, tn } from '../i18n';
import { fmtDate } from '../when';

export interface ErasureReport {
  erased: string[];
  kept: { ref: string; until: string | null }[];
}

/**
 * ERASE A CUSTOMER (GDPR Art. 17) — first shows which orders would lose the
 * person and which the law keeps, then does it. Two steps, because it cannot
 * be undone and a name can belong to two people. The same file in MOD-07 and
 * MOD-17 (deploy/test/vat.test.ts).
 */
export function EraseCustomer({ label, run }: { label: string; run: (subject: string, dryRun: boolean) => Promise<ErasureReport> }) {
  const [subject, setSubject] = useState('');
  const [found, setFound] = useState<{ subject: string; report: ErasureReport; done: boolean } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(who: string, dryRun: boolean) {
    setBusy(true);
    setError('');
    try {
      setFound({ subject: who, report: await run(who, dryRun), done: !dryRun });
      if (!dryRun) setSubject('');
    } catch (err) {
      setFound(null);
      setError(err instanceof Error ? err.message : t('Request failed'));
    } finally {
      setBusy(false);
    }
  }

  const { erased = [], kept = [] } = found?.report ?? {};
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void ask(subject.trim(), true);
      }}
    >
      <h2 className="section-title mono">{t('ERASE A CUSTOMER')}</h2>
      <p className="resource__desc">
        {t('For a request under Art. 17 GDPR. Name, address and contact are taken off the orders; numbers, articles and amounts stay. Orders the law makes you keep are left alone and listed with their date. Other modules and backups hold their own copies.')}
      </p>
      <label className="field">
        <span className="field__label mono">{label}</span>
        <input
          className="field__input"
          value={subject}
          onChange={(e) => {
            setSubject(e.target.value);
            setFound(null);
          }}
        />
      </label>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {found && (
        <div role="status">
          {erased.length + kept.length === 0 && <p className="resource__desc">{t('Nothing is stored under {subject}.', { subject: found.subject })}</p>}
          {erased.length > 0 && <p className="resource__desc">{found.done ? t('Erased from: {orders}', { orders: erased.join(', ') }) : t('Can be erased from: {orders}', { orders: erased.join(', ') })}</p>}
          {kept.length > 0 && (
            <p className="resource__desc">
              {t('Has to stay: {orders}', { orders: kept.map((k) => `${k.ref} (${k.until ? t('until {until}', { until: fmtDate(k.until) }) : t('not closed yet')})`).join(', ') })}
            </p>
          )}
        </div>
      )}
      <div className="modal__actions">
        <button className="btn btn--ghost" type="submit" disabled={busy || subject.trim() === ''}>
          {t('CHECK')}
        </button>
        {found && !found.done && erased.length > 0 && (
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void ask(found.subject, false)}>
            {tn(erased.length, 'ERASE FROM {n} RECORD FOR GOOD', 'ERASE FROM {n} RECORDS FOR GOOD')}
          </button>
        )}
      </div>
    </form>
  );
}
