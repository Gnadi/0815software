import { useCallback, useEffect, useRef, useState } from 'react';
import { CONFIRMED_BY_PERSON, type ProposalDetail, type ProposalStatus } from '../../shared/types';
import { Can, useCan } from '../access';
import { api } from '../api';
import { Head, makeGuard, when } from './common';
import { said, t, tx } from '../i18n';

const STATUS: Record<ProposalStatus, string> = {
  proposed: t('Waiting'),
  approved: t('Being carried out'),
  rejected: t('Rejected'),
  executed: t('Carried out'),
  failed: t('Failed'),
  unknown: t('Outcome unknown'),
};

/** In the history: what happened, not where it stands. */
const EVENT: Record<ProposalStatus, string> = { proposed: t('Proposed'), approved: t('Approved'), rejected: t('Rejected'), executed: t('Carried out'), failed: t('Failed'), unknown: t('No answer received') };

// The run badges' colours: waiting, under way, done, failed, stopped.
const TONE: Record<ProposalStatus, string> = { proposed: 'run-queued', approved: 'run-running', rejected: 'run-cancelled', executed: 'run-succeeded', failed: 'run-failed', unknown: 'run-paused' };

function Badge({ status }: { status: ProposalStatus }) {
  return <span className={`badge badge--${TONE[status]} mono`}>{STATUS[status]}</span>;
}

/** What my agents want to change, newest first. Only ever my own (invariant 7). */
export function ProposalsView({ open, onAuthLost }: { open: (id: number) => void; onAuthLost: () => void }) {
  const [filter, setFilter] = useState<ProposalStatus | ''>('proposed');
  const [items, setItems] = useState<ProposalDetail[] | null>(null);
  const [error, setError] = useState('');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const asked = ++latest.current;
    const { proposals } = await api.proposals(filter || undefined);
    if (asked !== latest.current) return;
    setItems(proposals);
  }, [filter]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  return (
    <section>
      <Head eyebrow={t('PROPOSALS')} title={t('Proposals')}>
        <select aria-label={t('Status')} className="field__input" value={filter} onChange={(e) => setFilter(e.target.value as ProposalStatus | '')}>
          <option value="proposed">{t('Waiting')}</option>
          <option value="">{t('All')}</option>
          <option value="executed">{t('Carried out')}</option>
          <option value="failed">{t('Failed')}</option>
          <option value="unknown">{t('Outcome unknown')}</option>
          <option value="rejected">{t('Rejected')}</option>
        </select>
      </Head>
      <p className="field__hint">
        {t('What an agent would change, it does not do itself: it proposes it, and only your approval carries it out — in your name.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Agent')}</th>
              <th>{t('Action')}</th>
              <th>{t('Status')}</th>
              <th>{t('Proposed')}</th>
            </tr>
          </thead>
          <tbody>
            {items?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  {t('No proposals.')}
                </td>
              </tr>
            )}
            {items?.map((p) => (
              <tr key={p.id} onClick={() => open(p.id)} className="is-clickable">
                <td className="table__id mono">{p.id}</td>
                <td>{p.agent_title}</td>
                <td>
                  <button type="button" className="linklike">{p.title}</button> <span className="mono field__hint">{p.action}</span>
                </td>
                <td>
                  <Badge status={p.status} />
                </td>
                <td className="mono">{when(p.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/** What the system outside answered, as it answered it; the errors and the confirmation are ours. */
const outcome = (detail: Record<string, unknown>) =>
  detail.result === undefined ? (detail.error === undefined ? pretty(detail) : said(String(detail.error))) : detail.result === CONFIRMED_BY_PERSON ? said(CONFIRMED_BY_PERSON) : String(detail.result);

/**
 * One proposal: what the agent wants, editable before approving. Approving
 * needs `edit` and carries it out at once; rejecting is open to anyone who
 * sees it — saying no never changes anything outside.
 */
export function ProposalDetailView({ id, back, openRun, onAuthLost }: { id: number; back: () => void; openRun: (id: number) => void; onAuthLost: () => void }) {
  const [p, setP] = useState<ProposalDetail | null>(null);
  const [text, setText] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const canApprove = useCan('edit');

  const reload = useCallback(async () => {
    const r = await api.proposal(id);
    setP(r.proposal);
    setText(pretty(r.proposal.final_arguments ?? r.proposal.arguments ?? {}));
    setChecked(false);
  }, [id]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const unknown = p?.status === 'unknown';

  const approve = async () => {
    let args: unknown;
    try {
      args = JSON.parse(text);
    } catch {
      setError(t('The input is not valid JSON.'));
      return;
    }
    setBusy(true);
    await guard(() => api.approveProposal(id, args as Record<string, unknown>, unknown));
    setBusy(false);
  };

  // A failed one may be approved again, corrected; the others are decided.
  const open = p?.status === 'proposed' || p?.status === 'failed' || unknown;
  const result = [...(p?.events ?? [])].reverse().find((e) => e.type === 'executed' || e.type === 'failed' || e.type === 'unknown');

  return (
    <section>
      <button className="backlink mono" onClick={back}>
        {t('← PROPOSALS')}
      </button>
      <Head eyebrow={t('PROPOSAL #{id}', { id })} title={p?.title ?? '…'}>
        {p && (
          <button className="btn btn--ghost" onClick={() => openRun(p.run_id)}>
            {t('Run #{id}', { id: p.run_id })}
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {p && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">{t('STATUS')}</div>
              <div className="stat__value">
                <Badge status={p.status} />
              </div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('AGENT')}</div>
              <div className="stat__value">{p.agent_title}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('ACTION')}</div>
              <div className="stat__value mono">{p.action}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('PROPOSED')}</div>
              <div className="stat__value mono">{when(p.created_at)}</div>
            </div>
          </div>
          {p.reason && <div className="resource__error mono" role="alert">{said(p.reason)}</div>}
          {result?.detail && (
            <>
              <h2 className="section-title mono">{result.type === 'executed' ? t('RESULT') : t('ERROR')}</h2>
              <pre className="mono">{outcome(result.detail)}</pre>
            </>
          )}
          <h2 className="section-title mono">{t('INPUT')}</h2>
          {p.arguments === null && p.final_arguments === null ? (
            <p className="field__hint">{t('Deleted after the retention period.')}</p>
          ) : open && canApprove ? (
            <label className="field">
              <span className="field__label mono">{t('What is carried out (JSON)')}</span>
              <textarea className="field__input mono" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
              <span className="field__hint">{t('You can change the input before you approve. What stands here is carried out.')}</span>
            </label>
          ) : (
            <pre className="mono">{pretty(p.final_arguments ?? p.arguments)}</pre>
          )}
          {unknown && (
            <div className="field">
              <p>
                {tx('The action was sent, but no answer came. {warning} Check there before you approve it once more — otherwise it may happen twice.', {
                  warning: <strong>{t('It may have been carried out all the same.')}</strong>,
                })}
              </p>
              <button className="btn btn--ghost" disabled={busy} onClick={() => void guard(() => api.confirmProposal(id))}>
                {t('It was carried out')}
              </button>
              <Can>
                <label>
                  <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> {t('I have checked: it was not carried out.')}
                </label>
              </Can>
            </div>
          )}
          {open && (
            <div className="form__actions">
              <Can>
                <button className="btn btn--primary" disabled={busy || (unknown && !checked)} onClick={() => void approve()}>
                  {busy ? t('Being carried out…') : p.status === 'failed' || unknown ? t('Approve again') : t('Approve and carry out')}
                </button>
              </Can>
              <>
                  <input aria-label={t('Reason (optional)')} className="field__input" placeholder={t('Reason (optional)')} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                  <button className="btn btn--ghost" disabled={busy} onClick={() => void guard(() => api.rejectProposal(id, reason))}>
                    {t('Reject')}
                  </button>
              </>
            </div>
          )}
          <h2 className="section-title mono">{t('HISTORY')}</h2>
          <ul className="mono">
            {p.events.map((e, i) => (
              <li key={i}>
                {when(e.at)} · {EVENT[e.type]} · {e.actor}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
