import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { Can } from '../access';
import { fmtEur } from '../format';
import type { OnlinePaymentRow } from '../../shared/types';
import { fmtDateTime } from '../when';
import { t } from '../i18n';
import { saidAbout } from '../server-texts';

/** What PS-08's words mean to the person who sent the link. */
function outcome(p: OnlinePaymentRow): string {
  if (p.problem) return t('Paid, but not booked — {problem}', { problem: saidAbout(p.problem) });
  if (p.status === 'refunded') return t('Paid and refunded');
  if (p.status === 'partially_refunded') return t('Paid, refunded in part');
  if (p.booked) return t('Paid and booked');
  if (p.status === 'failed') return t('Failed — nothing was charged');
  if (p.status === 'canceled') return t('Closed unpaid');
  if (p.status === 'requires_payment') return t('Not started, or the page has expired');
  return t('Waiting for the customer or the bank');
}

/**
 * Collecting the open amount online: a page at the payment provider to send to
 * the customer (server/online-payments.ts). Shown only where PS-08 is wired.
 * The page's address is not kept here; the button hands out the same page again
 * while it is open.
 */
export function OnlinePayments({
  invoiceId,
  openCents,
  payable,
  onChanged,
  onAuthLost,
}: {
  invoiceId: number;
  openCents: number;
  payable: boolean;
  /** Something may have been booked: the invoice has to be read again. */
  onChanged: () => Promise<void>;
  onAuthLost: () => void;
}) {
  const [configured, setConfigured] = useState(false);
  const [rows, setRows] = useState<OnlinePaymentRow[]>([]);
  const [link, setLink] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const answer = await api.onlinePayments(invoiceId);
      setConfigured(answer.configured);
      setRows(answer.online_payments);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Could not load the online payments'));
    }
  }, [invoiceId, onAuthLost]);

  // Another open amount means another page: the one shown is no longer good.
  useEffect(() => {
    setLink('');
    void load();
  }, [load, openCents]);

  async function start() {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const { payment } = await api.payOnline(invoiceId);
      setLink(payment.checkout_url ?? '');
      if (!payment.checkout_url) setNote(t('NO PAGE TO SEND: THE PROVIDER COLLECTS THIS PAYMENT ITSELF'));
      await load();
      await onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setError(err instanceof Error ? err.message : t('The payment could not be started'));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setNote(t('COPIED'));
    } catch {
      // Without HTTPS the browser gives a page no clipboard.
      setNote(t('COULD NOT COPY — SELECT THE LINK AND COPY IT BY HAND'));
    }
  }

  if (!configured && rows.length === 0 && !error) return null;

  return (
    <>
      <div className="section-title mono">{t('ONLINE PAYMENT')}</div>
      {error && (
        <div className="resource__error mono" role="alert">
          {error}
        </div>
      )}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">{t('STARTED')}</th>
                <th className="mono" style={{ textAlign: 'right' }}>{t('AMOUNT')}</th>
                <th className="mono">{t('OUTCOME')}</th>
                <th className="mono">{t('BY')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="mono table__id">{fmtDateTime(p.started_at)}</td>
                  <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(p.amount_cents)}</td>
                  <td className="note-cell">{outcome(p)}</td>
                  <td className="note-cell">{p.started_by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {configured && payable && (
        <Can>
          <div className="receive-bar">
            <button className="btn btn--ghost" type="button" disabled={busy} onClick={() => void start()}>
              {t('GET PAYMENT LINK FOR {amount}', { amount: fmtEur(openCents) })}
            </button>
            {link && (
              <>
                <label className="field" style={{ minWidth: 320, flex: 1 }}>
                  <span className="field__label mono">{t('SEND THIS TO THE CUSTOMER — GOOD FOR 24 HOURS')}</span>
                  <input className="field__input mono" readOnly value={link} onFocus={(e) => e.target.select()} />
                </label>
                <button className="btn btn--ghost" type="button" onClick={() => void copy()}>
                  {t('COPY')}
                </button>
              </>
            )}
            {note && (
              <span className="receive-bar__hint mono" role="status">
                {note}
              </span>
            )}
          </div>
        </Can>
      )}
    </>
  );
}
