import { useCallback, useEffect, useState } from 'react';
import type { MailboxStatus } from '../../shared/types';
import { api, ApiError, type SettingsView as SettingsData } from '../api';
import { fmtDateTime, orErased } from '../format';
import { EraseRequester } from './EraseRequester';
import { said, t, tn, tx, verbatim } from '../i18n';

/**
 * How the desk talks to requesters — a manager's screen: satisfaction
 * ratings, replies by email, and the support mailbox read through PS-05.
 * What needs a platform service says so when the service is not wired.
 */

const ACTION_LABEL: Record<string, string> = { created: t('NEW TICKET'), appended: t('REPLY'), noted: t('INTERNAL NOTE'), ignored: t('IGNORED'), failed: t('FAILED') };

/** What PS-05 says of a connection that does not work. */
const CONNECTION_LABEL: Record<string, string> = { disconnected: t('disconnected'), error: t('error') };

export function SettingsView({ onAuthLost }: { onAuthLost: () => void }) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [mailbox, setMailbox] = useState<MailboxStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const [s, m] = await Promise.all([api.settings(), api.mailbox()]);
      setData(s);
      setMailbox(m);
    } catch (err) {
      fail(err);
    }
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<string | void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const message = await action();
      if (message) setNotice(message);
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  const save = (values: Record<string, unknown>) =>
    run(async () => {
      await api.saveSettings(values);
      return t('Saved.');
    });

  if (!data || !mailbox) return error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>;
  const { settings } = data;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">
            {data.updated_by ? t('§ SUP.06 · SETTINGS · LAST CHANGED BY {name} · {at}', { name: data.updated_by.toUpperCase(), at: fmtDateTime(data.updated_at) }) : t('§ SUP.06 · SETTINGS')}
          </div>
          <h1 className="resource__title">{t('Settings')}</h1>
          <p className="resource__desc">
            {data.notification_configured
              ? tx('How the desk reaches requesters. Mail goes out through PS-03 (connected); links in it point to {address}.', { address: <span className="mono">{data.public_base_url}</span> })
              : tx('How the desk reaches requesters. Mail goes out through PS-03 (not connected — set NOTIFICATION_URL); links in it point to {address}.', { address: <span className="mono">{data.public_base_url}</span> })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {notice && <div className="mono table__id">{notice}</div>}

      <div className="section-title mono">{t('SATISFACTION RATINGS')}</div>
      <label className="check">
        <input type="checkbox" checked={settings.csat.enabled} disabled={busy} onChange={(e) => void save({ csat: { enabled: e.target.checked, invite_by_email: e.target.checked && settings.csat.invite_by_email } })} />
        <span>{t('The requester may rate a resolved ticket, 1 to 5 stars, on their status page — once per resolution.')}</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={settings.csat.invite_by_email} disabled={busy || !settings.csat.enabled || !data.notification_configured} onChange={(e) => void save({ csat: { invite_by_email: e.target.checked } })} />
        <span>
          {t('And is invited by email when a ticket is resolved.')}
          {!data.notification_configured && ` ${t('(Needs PS-03.)')}`}
        </span>
      </label>

      <div className="section-title mono">{t('REPLIES BY EMAIL')}</div>
      <label className="check">
        <input type="checkbox" checked={settings.reply_by_email} disabled={busy || !data.notification_configured} onChange={(e) => void save({ reply_by_email: e.target.checked })} />
        <span>
          {t('Public replies go to the requester by email, with the ticket reference in the subject so an answer finds its way back. Internal notes never do.')}
          {!data.notification_configured && ` ${t('(Needs PS-03.)')}`}
        </span>
      </label>

      <div className="section-title mono">{t('SUPPORT MAILBOX · PS-05')}</div>
      {!mailbox.configured ? (
        <p className="resource__desc">
          {tx('Not connected. Set {url} and {token}, and create an IMAP mailbox connection in PS-05. Until then mail can still come in through {route}.', {
            url: <span className="mono">{verbatim('INTEGRATION_URL')}</span>,
            token: <span className="mono">{verbatim('PLATFORM_SERVICE_TOKEN')}</span>,
            route: <span className="mono">{verbatim('POST /api/intake/email')}</span>,
          })}
        </p>
      ) : (
        <>
          <p className="resource__desc">
            {tx('New mail opens a ticket; a reply with {ref} in the subject lands on that ticket — as an internal note when it is not from the requester. Auto-replies and bounces are ignored. Each message is taken once, then marked read in the mailbox.', {
              ref: <span className="mono">{verbatim('[TKT-…]')}</span>,
            })}
          </p>
          {mailbox.connections_error && <div className="resource__error mono" role="alert">{verbatim(`PS-05: ${said(mailbox.connections_error)}`)}</div>}
          <div className="policy-grid">
            <label className="field">
              <span className="field__label mono">{t('MAILBOX')}</span>
              <select
                className="field__input"
                value={settings.mailbox.connection_id ?? ''}
                disabled={busy}
                onChange={(e) => void save({ mailbox: { connection_id: e.target.value === '' ? null : Number(e.target.value), enabled: e.target.value === '' ? false : settings.mailbox.enabled } })}
              >
                <option value="">{t('— choose —')}</option>
                {mailbox.connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.account ?? '—'} {c.status !== 'connected' && `(${CONNECTION_LABEL[c.status] ?? c.status})`}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field__label mono">{t('CHECK EVERY (SECONDS)')}</span>
              <input className="field__input" type="number" min={30} max={3600} defaultValue={settings.mailbox.poll_seconds} disabled={busy} onBlur={(e) => Number(e.target.value) !== settings.mailbox.poll_seconds && void save({ mailbox: { poll_seconds: Number(e.target.value) } })} />
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={settings.mailbox.enabled} disabled={busy || settings.mailbox.connection_id === null} onChange={(e) => void save({ mailbox: { enabled: e.target.checked } })} />
            <span>{t('Read it automatically while the server runs.')}</span>
          </label>
          <div className="editbar">
            <button
              className="btn btn--ghost"
              disabled={busy || settings.mailbox.connection_id === null}
              onClick={() =>
                void run(async () => {
                  const probe = await api.testMailbox();
                  return tn(probe.exists, 'Connected to {mailbox}: {n} message, {unseen} unread.', 'Connected to {mailbox}: {n} messages, {unseen} unread.', { mailbox: probe.mailbox, unseen: probe.unseen });
                })
              }
            >
              {t('TEST CONNECTION')}
            </button>
            <button
              className="btn btn--primary"
              disabled={busy || settings.mailbox.connection_id === null}
              onClick={() =>
                void run(async () => {
                  const r = await api.pollMailbox();
                  return [
                    tn(r.fetched, 'Read {n} message.', 'Read {n} messages.'),
                    r.duplicates > 0 && t('{n} taken before.', { n: r.duplicates }),
                    r.remaining > 0 && t('{n} more next time.', { n: r.remaining }),
                  ]
                    .filter(Boolean)
                    .join(' ');
                })
              }
            >
              {t('CHECK NOW →')}
            </button>
          </div>
          {mailbox.last_poll && (
            <p className={`mono table__id ${mailbox.last_poll.ok ? '' : 'resource__error'}`}>
              {mailbox.last_poll.ok
                ? tn(mailbox.last_poll.fetched, 'LAST CHECKED {at} · OK · {n} MESSAGE', 'LAST CHECKED {at} · OK · {n} MESSAGES', { at: fmtDateTime(mailbox.last_poll.at) })
                : t('LAST CHECKED {at} · FAILED · {error}', { at: fmtDateTime(mailbox.last_poll.at), error: said(mailbox.last_poll.error ?? '') })}
            </p>
          )}
          {mailbox.recent.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th className="mono">{t('RECEIVED')}</th>
                    <th className="mono">{t('FROM')}</th>
                    <th className="mono">{t('SUBJECT')}</th>
                    <th className="mono">{t('BECAME')}</th>
                  </tr>
                </thead>
                <tbody>
                  {mailbox.recent.map((m) => (
                    <tr key={m.id}>
                      <td className="mono table__id">{fmtDateTime(m.received_at)}</td>
                      <td>{m.from_address ?? '—'}</td>
                      <td>{orErased(m.subject)}</td>
                      <td className="mono">
                        {ACTION_LABEL[m.action]}
                        {m.ticket_ref ? ` · ${m.ticket_ref}` : ''}
                        {m.reason && <div className="table__id">{said(m.reason)}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      <div className="section-title mono">{t('ATTACHMENTS')}</div>
      <p className="resource__desc">
        {data.files_configured
          ? t('Stored in this module’s database, so a backup carries them; PS-06 keeps a copy of each.')
          : t('Stored in this module’s database, so a backup carries them.')}{' '}
        {tx('Limits are set with {size} and {count}.', {
          size: <span className="mono">{verbatim('ATTACHMENT_MAX_BYTES')}</span>,
          count: <span className="mono">{verbatim('ATTACHMENTS_PER_MESSAGE')}</span>,
        })}
      </p>
      {data.files_pending > 0 && (
        <p className="resource__desc">
          {tn(
            data.files_pending,
            '{n} copy of erased files still in PS-06. This is tried again every few minutes until PS-06 has deleted them.',
            '{n} copies of erased files still in PS-06. This is tried again every few minutes until PS-06 has deleted them.',
          )}
        </p>
      )}

      <EraseRequester onAuthLost={onAuthLost} onErased={() => void load()} />
    </div>
  );
}
