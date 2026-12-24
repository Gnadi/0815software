import { useCallback, useEffect, useState } from 'react';
import type { PaymentRunDetail, PaymentRunRow, RunStatus } from '../../shared/types';
import { api, ApiError, paymentRunXmlUrl } from '../api';
import { fmtDateTime, fmtEur } from '../format';
import { Can } from '../access';
import { t } from '../i18n';

/**
 * PAYMENT RUNS — the files, and what happened to each of them.
 *
 * A run ends in one of a few places: it is downloaded and uploaded to the bank
 * by hand and then confirmed as executed; or — when PS-12 Banking is wired —
 * sent straight to the bank over EBICS; or it is discarded and its bills go
 * back to open. Each is one click, and the screen says which bills are
 * affected either way, because "which of these files did I actually upload?"
 * is the question this list exists to answer three weeks later.
 *
 * **The download never goes away.** A bank connection is optional, and the
 * file is the fallback for every installation without one — and for the day
 * the connection is down.
 */

interface ListProps {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  created: t('READY TO UPLOAD'),
  submitted: t('SENT TO BANK'),
  executed: t('EXECUTED'),
  rejected: t('REFUSED BY BANK'),
  discarded: t('DISCARDED'),
};

export function PaymentRunsView({ onOpen, onAuthLost }: ListProps) {
  const [rows, setRows] = useState<PaymentRunRow[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const { runs } = await api.paymentRuns();
      setRows(runs);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load payment runs'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.06 · PAYABLES')}</div>
          <h1 className="resource__title">{t('Payment runs')}</h1>
          <p className="resource__desc">
            {t('Every pain.001 file this installation has produced. The message id is what your bank calls the same file.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('MESSAGE ID')}</th>
              <th className="mono">{t('EXECUTION')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('TRANSFERS')}</th>
              <th className="mono table__num">{t('TOTAL')}</th>
              <th className="mono">{t('CREATED')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((run) => (
              <tr key={run.id}>
                <td>
                  <button className="linklike mono" onClick={() => onOpen(run.id)}>
                    {run.message_id}
                  </button>
                </td>
                <td className="mono table__id">{run.execution_date}</td>
                <td>
                  <span className={`badge mono badge--run-${run.status}`}>{STATUS_LABEL[run.status]}</span>
                </td>
                <td className="table__num mono">{run.item_count}</td>
                <td className="table__num">{fmtEur(run.total_cents)}</td>
                <td className="mono table__id">{fmtDateTime(run.created_at)}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO PAYMENT RUNS YET — SELECT BILLS ON THE BILLS SCREEN')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface DetailProps {
  id: number;
  onBack: () => void;
  onAuthLost: () => void;
}

export function PaymentRunDetailView({ id, onBack, onAuthLost }: DetailProps) {
  const [run, setRun] = useState<PaymentRunDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setRun(await api.paymentRun(id));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the payment run'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Ask the bank service for the current word when a sent run is opened.
   *
   * A payment status report can arrive hours after the file went out, so the
   * run this screen loaded may be stale in exactly the way that matters: it
   * says "sent" when the bank has since refused it. Done here rather than in
   * the GET, so reading a run never makes a network call to a third party.
   *
   * Best-effort on purpose — a bank service that is down must not stop an
   * operator from looking at their own payment run.
   */
  useEffect(() => {
    if (run === null || run.status !== 'submitted' || run.bank_status === null) return;
    let cancelled = false;
    void api
      .refreshRun(run.id)
      .then((fresh) => {
        if (!cancelled) setRun(fresh);
      })
      .catch(() => {
        /* the run on screen is still the run; say nothing */
      });
    return () => {
      cancelled = true;
    };
    // Only when the identity of the loaded run changes, never on every render:
    // this fires a request.
  }, [run?.id, run?.status === 'submitted']);

  async function act(action: () => Promise<PaymentRunDetail>, fallback: string): Promise<void> {
    setBusy(true);
    try {
      setRun(await action());
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  if (!run) {
    return (
      <div>
        <button className="backlink mono" onClick={onBack}>
          {t('← PAYMENT RUNS')}
        </button>
        {error && <div className="resource__error mono" role="alert">{error}</div>}
      </div>
    );
  }

  const outcomeUnknown = run.status === 'submitted' && (run.bank_status === 'failed' || run.bank_status === 'unknown');
  const answered = run.items.some((item) => item.bank_status !== null);

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← PAYMENT RUNS')}
      </button>

      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.06 · SEPA CREDIT TRANSFER')}</div>
          <h1 className="resource__title mono">{run.message_id}</h1>
          <p className="resource__desc">
            {t('{item_count} transfer(s) of {total_cents} from {debtor_name}, to be executed on {execution_date}.', { item_count: run.item_count, total_cents: fmtEur(run.total_cents), debtor_name: run.debtor_name, execution_date: run.execution_date })}
          </p>
        </div>
        <div className="resource__actions">
          {/* A plain link: the browser downloads the file, and it never passes
              through JavaScript. Downloading again yields the same bytes. */}
          <a className="btn btn--primary" href={paymentRunXmlUrl(run.id)} download>
            {t('DOWNLOAD XML ↓')}
          </a>
          {run.status === 'created' && run.banking_configured && (
            <Can level="manage">
              <button
                className="btn btn--primary"
                disabled={busy}
                title={t('Send this file to the bank over EBICS, signed')}
                onClick={() => {
                  if (
                    window.confirm(
                      `Send ${run.message_id} to the bank? ${run.item_count} transfer(s), ` +
                        `${fmtEur(run.total_cents)}. This authorises the payment — it cannot be taken back here.`,
                    )
                  ) {
                    void act(() => api.submitRun(run.id), t('Could not send the run to the bank'));
                  }
                }}
              >
                {t('SEND VIA EBICS →')}
              </button>
            </Can>
          )}
          {run.status === 'submitted' && (
            <Can>
              <button
                className="btn"
                disabled={busy}
                title={t('Ask the bank service for this order’s current status')}
                onClick={() => void act(() => api.refreshRun(run.id), t('Could not refresh the bank status'))}
              >
                {t('REFRESH STATUS')}
              </button>
            </Can>
          )}
          {outcomeUnknown && (
            <Can level="manage">
              <button
                className="btn btn--ghost"
                disabled={busy}
                title={t('Only after your bank confirmed that it never received this file')}
                onClick={() => {
                  if (
                    window.confirm(
                      `Has your bank confirmed that ${run.message_id} never arrived? Its bills go back to open. ` +
                        'If the bank does have the file, they will be paid twice.',
                    )
                  ) {
                    void act(() => api.releaseRun(run.id), t('Could not release the run'));
                  }
                }}
              >
                {t('BANK NEVER GOT IT')}
              </button>
            </Can>
          )}
          {(run.status === 'created' || run.status === 'submitted') && (
            <>
              <Can level="manage">
                <button
                  className="btn"
                  disabled={busy}
                  title={t('The bank has executed this file — settle every bill in it')}
                  onClick={() => void act(() => api.markRunExecuted(run.id), t('Could not confirm the run'))}
                >
                  {t('MARK EXECUTED')}
                </button>
              </Can>
              {run.status === 'created' && (
                <Can level="manage">
                  <button
                    className="btn btn--ghost"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          t('Discard this run? Its bills go back to open, and the file must not be uploaded.'),
                        )
                      ) {
                        void act(() => api.discardRun(run.id), t('Could not discard the run'));
                      }
                    }}
                  >
                    {t('DISCARD')}
                  </button>
                </Can>
              )}
            </>
          )}
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="stat-row">
        <div className="stat">
          <div className="stat__label mono">{t('STATUS')}</div>
          <div className="stat__value">
            <span className={`badge mono badge--run-${run.status}`}>{STATUS_LABEL[run.status]}</span>
          </div>
        </div>
        <div className="stat stat--total">
          <div className="stat__label mono">{t('CONTROL SUM')}</div>
          <div className="stat__value">{fmtEur(run.total_cents)}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('DEBTOR ACCOUNT')}</div>
          <div className="stat__value stat__value--small mono">{run.debtor_iban}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('CREATED')}</div>
          <div className="stat__value stat__value--small mono">{fmtDateTime(run.created_at)}</div>
        </div>
      </div>

      {run.status === 'created' && run.pain_version === 'pain.001.001.03' && (
        <div className="resource__error mono" role="alert">
          {t('THIS FILE IS IN THE OLDER FORMAT PAIN.001.001.03, WHICH GERMAN BANKS NO LONGER ACCEPT FROM NOVEMBER 2026. IF YOURS REFUSES IT, DISCARD THE RUN AND CREATE IT AGAIN.')}
        </div>
      )}
      {run.status === 'created' && (
        <p className="resource__desc">
          {run.banking_configured
            ? t('Send it over EBICS, or download the file and upload it in your online banking — either way, mark the run executed once the bank has paid it.')
            : t('Upload the file in your online banking (SEPA credit transfer / file upload), authorise it there, then mark the run executed here so its bills are settled.')}
        </p>
      )}

      {/* The bank's own word, when there is one. `failed` gets its own
          treatment because it is the case that needs a person: the file may
          or may not have reached the bank, and neither resending nor
          forgetting it is safe. */}
      {outcomeUnknown && (
        <div className="resource__error mono" role="alert">
          {t('THE CONVERSATION WITH THE BANK BROKE — WHETHER THE FILE ARRIVED IS UNKNOWN. CHECK IN YOUR ONLINE BANKING BEFORE SENDING ANYTHING ELSE. {bank_message}', { bank_message: run.bank_message?.toUpperCase() })}
        </div>
      )}
      {run.bank_status === 'partial' && (
        <div className="resource__error mono" role="alert">
          {t('THE BANK REFUSED PART OF THIS FILE. ONLY THE BILLS MARKED REFUSED BELOW ARE BACK TO OPEN; THE OTHERS STAY WITH THIS RUN AND MUST NOT BE PAID AGAIN.')}
        </div>
      )}
      {run.bank_status === 'contested' && (
        <div className="resource__error mono" role="alert">
          {t('THE BANK HAS REPORTED THIS FILE BOTH AS PAID AND AS REFUSED. NOTHING WAS CHANGED HERE — CHECK THE ACCOUNT STATEMENT BEFORE PAYING ANY OF THESE BILLS AGAIN.')}
        </div>
      )}
      {run.status === 'rejected' && (
        <div className="resource__error mono" role="alert">
          THE BANK REFUSED THIS FILE{run.bank_message ? ` — ${run.bank_message.toUpperCase()}` : ''}. ITS BILLS
          ARE BACK TO OPEN; BUILD A NEW RUN, WHICH GETS A NEW MESSAGE ID.
        </div>
      )}
      {run.banking_order_id !== null && (
        <p className="resource__desc mono">
          BANK ORDER {run.banking_order_id}
          {run.bank_status ? ` · ${run.bank_status.toUpperCase()}` : ''}
          {run.submitted_at ? ` · SENT ${fmtDateTime(run.submitted_at)}` : ''}
        </p>
      )}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">#</th>
              <th className="mono">{t('CREDITOR')}</th>
              <th className="mono">{t('IBAN')}</th>
              <th className="mono">{t('END-TO-END ID')}</th>
              <th className="mono">{t('PURPOSE')}</th>
              {answered && <th className="mono">{t('BANK')}</th>}
              <th className="mono table__num">{t('AMOUNT')}</th>
            </tr>
          </thead>
          <tbody>
            {run.items.map((item) => (
              <tr key={item.bill_id}>
                <td className="mono table__id">{item.position}</td>
                <td>{item.creditor_name}</td>
                <td className="mono table__id">{item.creditor_iban}</td>
                <td className="mono table__id">{item.end_to_end_id}</td>
                <td className="mono table__id">{item.remittance}</td>
                {answered && (
                  <td className="mono table__id" title={item.bank_message ?? undefined}>
                    {item.bank_status === null
                      ? '—'
                      : item.bank_status === 'rejected'
                        ? `REFUSED${item.bank_message ? ` — ${item.bank_message}` : ''}`
                        : item.bank_status === 'settled'
                          ? t('PAID')
                          : t('UNCLEAR')}
                  </td>
                )}
                <td className="table__num">{fmtEur(item.amount_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
