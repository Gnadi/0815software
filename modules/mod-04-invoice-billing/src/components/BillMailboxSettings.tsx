import { useCallback, useEffect, useState } from 'react';
import type { BillMailboxStatus } from '../../shared/types';
import { api } from '../api';
import { useCan } from '../access';
import { fmtDateTime } from '../when';
import { said, t, tn } from '../i18n';

/** PS-05's words for a connection that does not work. */
const CONNECTION_STATUS: Record<string, string> = { disconnected: t('disconnected'), error: t('faulty') };

/**
 * Which mailbox is read for supplier invoices (server/bill-mailbox.ts) — the
 * administrator's: whoever does not hold `manage` does not see it, as the
 * list of mailboxes is PS-05's.
 */
export function BillMailboxSettings({ onError }: { onError: (err: unknown) => void }) {
  const [state, setState] = useState<BillMailboxStatus | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const canManage = useCan('manage');

  const load = useCallback(async () => setState(await api.billMailbox()), []);

  useEffect(() => {
    if (canManage) load().catch(onError);
  }, [canManage, load, onError]);

  if (!canManage || !state) return null;

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setNotice('');
    try {
      setNotice(await action());
    } catch (err) {
      onError(err);
    } finally {
      // A failed read is on record too: the last one, and its error.
      await load().catch(onError);
      setBusy(false);
    }
  }
  const save = (values: Record<string, unknown>) =>
    run(async () => {
      await api.saveBillMailbox(values);
      return t('Saved.');
    });
  const number = (field: 'poll_seconds' | 'retention_days', label: string, min: number, max: number) => (
    <label className="field">
      <span className="field__label mono">{label}</span>
      <input
        key={state[field]}
        className="field__input"
        type="number"
        min={min}
        max={max}
        defaultValue={state[field]}
        disabled={busy}
        onBlur={(e) => e.target.value !== '' && Number(e.target.value) !== state[field] && void save({ [field]: Number(e.target.value) })}
      />
    </label>
  );

  return (
    <>
      <div className="section-title mono">{t('BILLS · THE MAILBOX SUPPLIERS WRITE TO')}</div>
      <p className="resource__desc mono">
        {state.configured
          ? t('PS-05 reads the mailbox. PDF, XML and scans wait on the Bills screen until somebody enters them or sets them aside — none becomes a bill by itself. Every unread message is taken and marked read, so give invoices a mailbox of their own, which nothing else reads.')
          : t('Not connected: set INTEGRATION_URL and PLATFORM_SERVICE_TOKEN, and create a mailbox connection (imap) in PS-05, to collect supplier invoices from a mailbox.')}
        {state.updated_at && ` ${t('Last changed by {person}, {time}.', { person: state.updated_by, time: fmtDateTime(state.updated_at) })}`}
      </p>
      {state.connections_error && <div className="resource__error mono" role="alert">{t('PS-05: {problem}', { problem: said(state.connections_error) })}</div>}
      {state.configured && (
        <label className="incoming__switch">
          <input type="checkbox" checked={state.enabled} disabled={busy || state.connection_id === null} onChange={(e) => void save({ enabled: e.target.checked })} />
          <span>{t('Read the mailbox while the server runs.')}</span>
        </label>
      )}
      <div className="editor__meta">
        {state.configured && (
          <>
            <label className="field">
              <span className="field__label mono">{t('MAILBOX')}</span>
              <select
                className="field__input"
                value={state.connection_id ?? ''}
                disabled={busy}
                onChange={(e) => void save(e.target.value === '' ? { connection_id: null, enabled: false } : { connection_id: Number(e.target.value) })}
              >
                <option value="">{t('— choose —')}</option>
                {/* PS-05 away: the one chosen is still the one that is read. */}
                {state.connection_id !== null && !state.connections.some((c) => c.id === state.connection_id) && <option value={state.connection_id}>{t('Connection #{number}', { number: state.connection_id })}</option>}
                {state.connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.account ?? '—'} {c.status !== 'connected' ? `(${CONNECTION_STATUS[c.status] ?? c.status})` : ''}
                  </option>
                ))}
              </select>
            </label>
            {number('poll_seconds', t('READ IT EVERY (SECONDS)'), 30, 3600)}
          </>
        )}
        {number('retention_days', t('DELETE WHAT BECAME NO BILL AFTER (DAYS)'), 30, 3650)}
      </div>
      {state.configured && (
        <div className="incoming__buttons">
          <button
            className="btn btn--ghost"
            disabled={busy || state.connection_id === null}
            onClick={() =>
              void run(async () => {
                const probe = await api.testBillMailbox();
                return tn(probe.exists, 'Connected to {mailbox}: {n} message, {unread} unread.', 'Connected to {mailbox}: {n} messages, {unread} unread.', { mailbox: probe.mailbox, unread: probe.unseen });
              })
            }
          >
            {t('TEST CONNECTION')}
          </button>
          <button
            className="btn"
            disabled={busy || state.connection_id === null}
            onClick={() =>
              void run(async () => {
                const r = await api.pollBillMailbox();
                return [
                  tn(r.messages, '{n} message read.', '{n} messages read.'),
                  tn(r.documents, '{n} document to look at.', '{n} documents to look at.'),
                  r.without_document > 0 && t('Without a document: {count}.', { count: r.without_document }),
                  r.taken_before > 0 && t('Taken before: {count}.', { count: r.taken_before }),
                  r.remaining > 0 && t('Left for next time: {count}.', { count: r.remaining }),
                ]
                  .filter(Boolean)
                  .join(' ');
              })
            }
          >
            {busy ? t('WORKING…') : t('READ IT NOW')}
          </button>
        </div>
      )}
      {notice && <p className="mono table__id" role="status">{notice}</p>}
      {state.last_poll && (
        <p className={state.last_poll.ok ? 'mono table__id' : 'resource__error mono'} role={state.last_poll.ok ? undefined : 'alert'}>
          {state.last_poll.ok
            ? t('LAST READ {time} · OK · {count} NEW', { time: fmtDateTime(state.last_poll.at), count: state.last_poll.messages })
            : t('LAST READ {time} · FAILED · {problem}', { time: fmtDateTime(state.last_poll.at), problem: said(state.last_poll.error ?? '') })}
        </p>
      )}
    </>
  );
}
