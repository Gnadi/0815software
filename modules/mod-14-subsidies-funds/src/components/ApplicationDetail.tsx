import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  AwardCorrection,
  ApplicationDetail as ApplicationDetailData,
  ApplicationEvent,
  ApplicationStatus,
} from '../../shared/types';
import { api, ApiError } from '../api';
import { eurosToCents, fmtDate, fmtDateTime, fmtEur, centsToInput, localToday, statusLabel } from '../format';
import { DeadlineBadge, StatusBadge } from './Badges';
import { Can, useCan } from '../access';
import { t } from '../i18n';

interface Props {
  applicationId: number;
  onBack: () => void;
  onAuthLost: () => void;
}

/** The states inside a sentence of the timeline; on a badge they are `statusLabel`. */
const STEPS: Record<ApplicationStatus, string> = {
  draft: t('draft{#state}'),
  submitted: t('submitted{#state}'),
  under_review: t('under review{#state}'),
  approved: t('approved{#state}'),
  rejected: t('rejected{#state}'),
  withdrawn: t('withdrawn{#state}'),
};

function eventLine(ev: ApplicationEvent): string {
  if (ev.type === 'created') return t('Application created as a draft.');
  const base = `${ev.from_status ? STEPS[ev.from_status] : '—'} → ${STEPS[ev.to_status]}`;
  if (ev.to_status === 'approved' && ev.approved_amount_cents !== null) {
    return t('{step} · approved {amount}', { step: base, amount: fmtEur(ev.approved_amount_cents) });
  }
  return base;
}

function correctionLine(c: AwardCorrection, app: ApplicationDetailData): string {
  if (c.kind === 'reduction') return t('Grant reduced');
  if (c.kind === 'repayment') return t('Paid back to the funding body');
  if (c.kind === 'tranche_cancelled') {
    const tranche = app.tranches.find((x) => x.id === c.disbursement_id);
    return t('Tranche of {date} cancelled — entered wrongly', { date: tranche ? fmtDate(tranche.disbursed_on) : '' });
  }
  const wrong = app.corrections.find((x) => x.id === c.correction_id);
  return t('Taken back: “{entry}”', { entry: wrong ? correctionLine(wrong, app) : '' });
}

/** What the form at the bottom of the award is about to record. */
type Correcting = { kind: 'reduction' | 'repayment' } | { kind: 'tranche_cancelled'; tranche_id: number } | { kind: 'cancelled'; correction_id: number };

export function ApplicationDetail({ applicationId, onBack, onAuthLost }: Props) {
  const [app, setApp] = useState<ApplicationDetailData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [approveAmount, setApproveAmount] = useState('');
  const [showApprove, setShowApprove] = useState(false);
  // Whether an obligation is done stays visible; only an editor may tick it.
  const canEdit = useCan();
  const [tranche, setTranche] = useState({ on: localToday(), amount: '', reference: '', note: '' });
  const [correcting, setCorrecting] = useState<Correcting | null>(null);
  const [correction, setCorrection] = useState({ on: localToday(), amount: '', reason: '' });
  const [obligation, setObligation] = useState({ title: '', due: '' });

  const load = useCallback(async () => {
    try {
      setApp(await api.application(applicationId));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the application'));
    }
  }, [applicationId, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<ApplicationDetailData>) {
    setBusy(true);
    setError('');
    try {
      setApp(await fn());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? err.message : t('Action failed'));
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function move(to: ApplicationStatus) {
    if (to === 'approved') {
      setShowApprove(true);
      return;
    }
    await act(() => api.transition(applicationId, { to })).catch(() => {});
  }

  async function submitApprove(event: FormEvent) {
    event.preventDefault();
    const cents = eurosToCents(approveAmount);
    if (cents === null) {
      setError(t('Approved amount must be an amount like 30000 or 30000.00'));
      return;
    }
    try {
      await act(() => api.transition(applicationId, { to: 'approved', approved_amount_cents: cents }));
      setShowApprove(false);
      setApproveAmount('');
    } catch {
      /* error already surfaced */
    }
  }

  async function addTranche(event: FormEvent) {
    event.preventDefault();
    const cents = eurosToCents(tranche.amount);
    if (cents === null) {
      setError(t('Tranche amount must be an amount like 5000 or 5000.00'));
      return;
    }
    try {
      await act(() =>
        api.addTranche(applicationId, {
          disbursed_on: tranche.on,
          amount_cents: cents,
          reference: tranche.reference || null,
          note: tranche.note || null,
        }),
      );
      setTranche({ on: localToday(), amount: '', reference: '', note: '' });
    } catch {
      /* error already surfaced (e.g. over-disbursement 422) */
    }
  }

  function startCorrecting(what: Correcting, amount = '') {
    setCorrecting(what);
    setCorrection({ on: localToday(), amount, reason: '' });
  }

  async function submitCorrection(event: FormEvent) {
    event.preventDefault();
    if (!correcting) return;
    const withAmount = correcting.kind === 'reduction' || correcting.kind === 'repayment';
    const cents = withAmount ? eurosToCents(correction.amount) : null;
    if (withAmount && cents === null) {
      setError(t('The amount must be an amount like 2000 or 2000.00'));
      return;
    }
    try {
      await act(() => api.addCorrection(applicationId, { ...correcting, amount_cents: cents, effective_on: correction.on, reason: correction.reason }));
      setCorrecting(null);
    } catch {
      /* error already surfaced */
    }
  }

  async function addObligation(event: FormEvent) {
    event.preventDefault();
    try {
      await act(() => api.addObligation(applicationId, { title: obligation.title, due_date: obligation.due }));
      setObligation({ title: '', due: '' });
    } catch {
      /* error already surfaced */
    }
  }

  if (!app) {
    return (
      <div>
        <button className="backlink mono" onClick={onBack}>
          {t('← BACK TO APPLICATIONS')}
        </button>
        {error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>}
      </div>
    );
  }

  const approved = app.status === 'approved';
  const remaining = app.remaining_cents ?? 0;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← BACK TO APPLICATIONS')}
      </button>

      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{app.ref} · {app.program_name.toUpperCase()}</div>
          <h1 className="resource__title">{app.title}</h1>
          <p className="resource__desc">
            {app.funding_body}
            {app.reference ? ` · ${t('case {reference}', { reference: app.reference })}` : ''}
            {app.submission_date ? ` · ${t('submitted {date}', { date: fmtDate(app.submission_date) })}` : ''}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="detail">
        <div className="detail__main">
          {app.notes && (
            <div className="panel">
              <div className="panel__title mono">{t('NOTES')}</div>
              <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{app.notes}</div>
            </div>
          )}

          <div className="section-title mono">{t('STATUS TIMELINE · APPEND-ONLY')}</div>
          <div className="thread">
            {app.events.map((ev) => (
              <div className="event" key={ev.id}>
                <div className="event__meta">
                  <span className="event__when mono">{fmtDateTime(ev.created_at)}</span>
                  <span className="event__actor">{ev.actor}</span>
                </div>
                <div className="event__body">
                  {eventLine(ev)}
                  {ev.note && <div className="event__note">{ev.note}</div>}
                </div>
              </div>
            ))}
          </div>

          <div className="section-title mono">{t('DISBURSEMENTS · TRANCHES')}</div>
          <div className="rows">
            {app.tranches.map((tr) => (
              <div className="linerow" key={tr.id}>
                <div className="linerow__main">
                  <span className="linerow__title">
                    {fmtDate(tr.disbursed_on)}
                    {tr.cancelled ? ` · ${t('CANCELLED')}` : ''}
                  </span>
                  <span className="linerow__meta mono">
                    {tr.reference ?? t('no reference')}
                    {tr.note ? ` · ${tr.note}` : ''}
                  </span>
                </div>
                <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <span className="linerow__amount" style={tr.cancelled ? { textDecoration: 'line-through' } : undefined}>{fmtEur(tr.amount_cents)}</span>
                  {!tr.cancelled && (
                    <Can>
                      <button
                        className="chooser__btn"
                        aria-label={t('Cancel the tranche of {date}', { date: fmtDate(tr.disbursed_on) })}
                        disabled={busy}
                        onClick={() => startCorrecting({ kind: 'tranche_cancelled', tranche_id: tr.id })}
                      >
                        {t('CANCEL{#document}')}
                      </button>
                    </Can>
                  )}
                </span>
              </div>
            ))}
            {app.tranches.length === 0 && <div className="rows__empty mono">{t('NO TRANCHES RECORDED')}</div>}
          </div>

          {approved && remaining > 0 && (
            <Can>
              <form className="form" style={{ marginTop: 16 }} onSubmit={(e) => void addTranche(e)}>
                <div className="form__grid">
                  <label className="field">
                    <span className="field__label mono">{t('DISBURSED ON')}</span>
                    <input className="field__input" type="date" value={tranche.on} onChange={(e) => setTranche({ ...tranche, on: e.target.value })} required />
                  </label>
                  <label className="field">
                    <span className="field__label mono">{t('AMOUNT (EUR)')}</span>
                    <input className="field__input" value={tranche.amount} onChange={(e) => setTranche({ ...tranche, amount: e.target.value })} placeholder={centsToInput(remaining)} required />
                  </label>
                  <label className="field">
                    <span className="field__label mono">{t('REFERENCE')}</span>
                    <input className="field__input" value={tranche.reference} onChange={(e) => setTranche({ ...tranche, reference: e.target.value })} />
                  </label>
                </div>
                <div className="form__hint mono">{t('REMAINING {amount} — a tranche above this is rejected (422).', { amount: fmtEur(remaining) })}</div>
                <div className="form__actions">
                  <button className="btn btn--primary" type="submit" disabled={busy}>
                    {t('RECORD TRANCHE →')}
                  </button>
                </div>
              </form>
            </Can>
          )}

          {approved && (
            <>
              <div className="section-title mono">{t('CHANGES TO THE GRANT · APPEND-ONLY')}</div>
              <div className="rows">
                {app.corrections.map((c) => (
                  <div className="linerow" key={c.id}>
                    <div className="linerow__main">
                      <span className="linerow__title">
                        {correctionLine(c, app)}
                        {c.cancelled ? ` · ${t('TAKEN BACK')}` : ''}
                      </span>
                      <span className="linerow__meta mono">
                        {fmtDate(c.effective_on)} · {c.reason} · {c.actor}
                      </span>
                    </div>
                    <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      <span className="linerow__amount" style={c.cancelled ? { textDecoration: 'line-through' } : undefined}>{fmtEur(c.amount_cents)}</span>
                      {c.kind !== 'cancelled' && !c.cancelled && (
                        <Can>
                          <button
                            className="chooser__btn"
                            aria-label={t('Take back: {entry}, {date}', { entry: correctionLine(c, app), date: fmtDate(c.effective_on) })}
                            disabled={busy}
                            onClick={() => startCorrecting({ kind: 'cancelled', correction_id: c.id })}
                          >
                            {t('TAKE BACK{#entry}')}
                          </button>
                        </Can>
                      )}
                    </span>
                  </div>
                ))}
                {app.corrections.length === 0 && <div className="rows__empty mono">{t('NONE')}</div>}
              </div>
              <Can>
                <div className="chooser" style={{ marginTop: 16 }}>
                  <button className="chooser__btn" disabled={busy || app.granted_cents === 0} onClick={() => startCorrecting({ kind: 'reduction' })}>
                    {t('REDUCE THE GRANT')}
                  </button>
                  {app.repayable_cents > 0 && (
                    <button className="chooser__btn" disabled={busy} onClick={() => startCorrecting({ kind: 'repayment' }, centsToInput(app.repayable_cents))}>
                      {t('RECORD REPAYMENT')}
                    </button>
                  )}
                </div>
                {correcting && (
                  <form className="form" style={{ marginTop: 16 }} onSubmit={(e) => void submitCorrection(e)}>
                    <div className="form__hint mono">
                      {correcting.kind === 'reduction'
                        ? t('THE FUNDING BODY GRANTS LESS THAN IT APPROVED — the whole amount if it was revoked.')
                        : correcting.kind === 'repayment'
                          ? t('OWED BACK {amount}', { amount: fmtEur(app.repayable_cents) })
                          : correcting.kind === 'tranche_cancelled'
                            ? t('THE TRANCHE WAS ENTERED WRONGLY. It stays readable and no longer counts.')
                            : t('THE ENTRY WAS WRONG. It stays readable and no longer counts.')}
                    </div>
                    <div className="form__grid">
                      {(correcting.kind === 'reduction' || correcting.kind === 'repayment') && (
                        <label className="field">
                          <span className="field__label mono">{correcting.kind === 'reduction' ? t('REDUCED BY (EUR)') : t('PAID BACK (EUR)')}</span>
                          <input className="field__input" value={correction.amount} onChange={(e) => setCorrection({ ...correction, amount: e.target.value })} required />
                        </label>
                      )}
                      <label className="field">
                        <span className="field__label mono">{t('DATE')}</span>
                        <input className="field__input" type="date" value={correction.on} onChange={(e) => setCorrection({ ...correction, on: e.target.value })} required />
                      </label>
                      <label className="field">
                        <span className="field__label mono">{t('REASON')}</span>
                        <input className="field__input" value={correction.reason} onChange={(e) => setCorrection({ ...correction, reason: e.target.value })} required maxLength={500} />
                      </label>
                    </div>
                    <div className="form__actions">
                      <button className="btn btn--primary" type="submit" disabled={busy}>
                        {t('RECORD →')}
                      </button>
                      <button className="btn btn--ghost" type="button" onClick={() => setCorrecting(null)}>
                        {t('CANCEL')}
                      </button>
                    </div>
                  </form>
                )}
              </Can>
            </>
          )}

          <div className="section-title mono">{t('REPORTING OBLIGATIONS')}</div>
          <div className="rows">
            {app.obligations.map((o) => (
              <div className="linerow" key={o.id}>
                <div className="linerow__main">
                  <span className="linerow__title">{o.title}</span>
                  <span className="linerow__meta mono">
                    {t('due {date}', { date: fmtDate(o.due_date) })}
                    {o.done_at ? ` · ${t('done {date}', { date: fmtDate(o.done_at) })}` : ''}
                  </span>
                </div>
                <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <DeadlineBadge state={o.state} />
                  <button className={`chooser__btn ${o.done ? 'is-active' : ''}`} disabled={busy || !canEdit} onClick={() => void act(() => api.toggleObligation(o.id)).catch(() => {})}>
                    {o.done ? t('DONE') : t('MARK DONE{#obligation}')}
                  </button>
                </span>
              </div>
            ))}
            {app.obligations.length === 0 && <div className="rows__empty mono">{t('NO OBLIGATIONS')}</div>}
          </div>

          {approved && (
            <Can>
              <form className="form" style={{ marginTop: 16 }} onSubmit={(e) => void addObligation(e)}>
                <div className="form__grid">
                  <label className="field">
                    <span className="field__label mono">{t('OBLIGATION TITLE')}</span>
                    <input className="field__input" value={obligation.title} onChange={(e) => setObligation({ ...obligation, title: e.target.value })} placeholder={t('Interim report')} required />
                  </label>
                  <label className="field">
                    <span className="field__label mono">{t('DUE DATE')}</span>
                    <input className="field__input" type="date" value={obligation.due} onChange={(e) => setObligation({ ...obligation, due: e.target.value })} required />
                  </label>
                </div>
                <div className="form__actions">
                  <button className="btn btn--primary" type="submit" disabled={busy}>
                    {t('ADD OBLIGATION →')}
                  </button>
                </div>
              </form>
            </Can>
          )}
        </div>

        <aside className="detail__side">
          <div className="panel">
            <div className="panel__title mono">{t('STATE')}</div>
            <div className="panel__row">
              <span className="mono">{t('STATUS')}</span>
              <StatusBadge status={app.status} />
            </div>
            <div className="panel__row">
              <span className="mono">{t('ELIGIBLE COSTS')}</span>
              <span className="num mono">{fmtEur(app.eligible_costs_cents)}</span>
            </div>
            <div className="panel__row">
              <span className="mono">{t('FUNDING CAP · {rate}%', { rate: app.funding_rate })}</span>
              <span className="num mono">{fmtEur(app.funding_cap_cents)}</span>
            </div>
            <div className="panel__row">
              <span className="mono">{t('REQUESTED{#money}')}</span>
              <span className="num mono">{fmtEur(app.requested_amount_cents)}</span>
            </div>
            <div className="panel__row">
              <span className="mono">{t('APPROVED')}</span>
              <span className="num mono">{app.approved_amount_cents === null ? '—' : fmtEur(app.approved_amount_cents)}</span>
            </div>
            {app.granted_cents !== app.approved_amount_cents && (
              <div className="panel__row">
                <span className="mono">{t('GRANTED NOW')}</span>
                <span className="num mono">{app.granted_cents === null ? '—' : fmtEur(app.granted_cents)}</span>
              </div>
            )}
            <div className="panel__row">
              <span className="mono">{t('DISBURSED')}</span>
              <span className="num mono">{approved ? fmtEur(app.disbursed_cents) : '—'}</span>
            </div>
            <div className="panel__row panel__row--strong">
              <span className="mono">{t('REMAINING')}</span>
              <span className="num mono">{app.remaining_cents === null ? '—' : fmtEur(app.remaining_cents)}</span>
            </div>
            {app.repayable_cents > 0 && (
              <div className="panel__row panel__row--strong">
                <span className="mono">{t('OWED BACK')}</span>
                <span className="num mono">{fmtEur(app.repayable_cents)}</span>
              </div>
            )}
            {app.fully_disbursed && (app.granted_cents ?? 0) > 0 && <div className="form__hint mono" style={{ color: 'var(--ok)' }}>{t('FULLY DISBURSED ✓')}</div>}
          </div>

          <div className="panel">
            <div className="panel__title mono">{t('ADVANCE STATUS')}</div>
            {app.allowed_transitions.length === 0 ? (
              <div className="form__hint mono">{t('TERMINAL — NO FURTHER MOVES')}</div>
            ) : (
              <Can>
                <div className="chooser">
                  {app.allowed_transitions.map((to) => (
                    <button
                      key={to}
                      className={`chooser__btn ${to === 'rejected' || to === 'withdrawn' ? 'chooser__btn--danger' : ''}`}
                      disabled={busy}
                      onClick={() => void move(to)}
                    >
                      {statusLabel(to)}
                    </button>
                  ))}
                </div>
              </Can>
            )}
            {showApprove && (
              <Can>
                <form onSubmit={(e) => void submitApprove(e)} style={{ display: 'grid', gap: 10, marginTop: 8 }}>
                  <label className="field">
                    <span className="field__label mono">{t('APPROVED AMOUNT (EUR)')}</span>
                    <input className="field__input" value={approveAmount} onChange={(e) => setApproveAmount(e.target.value)} placeholder={centsToInput(app.requested_amount_cents)} autoFocus />
                  </label>
                  <div className="form__hint mono">{t('MAX GRANT {amount} — above it is rejected (422).', { amount: fmtEur(app.max_grant_cents) })}</div>
                  <div className="chooser">
                    <button className="btn btn--primary btn--sm" type="submit" disabled={busy}>
                      {t('APPROVE →')}
                    </button>
                    <button className="chooser__btn" type="button" onClick={() => setShowApprove(false)}>
                      {t('CANCEL')}
                    </button>
                  </div>
                </form>
              </Can>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
