import { useCallback, useEffect, useState } from 'react';
import type { OfferDetail as Detail } from '../../shared/types';
import { api, ApiError, offerPdfUrl } from '../api';
import { fmtDate, fmtDateTime, fmtEur, fmtQty } from '../format';
import { StatusBadge } from './StatusBadge';
import { Can } from '../access';
import { fmtRate } from '../../shared/vat';
import { Modal } from './Modal';
import { msg } from '../../shared/i18n';
import { said, t, tx } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onEdit: (id: number) => void;
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

const EVENT_LABELS: Record<string, string> = {
  created: t('CREATED'),
  sent: t('SENT'),
  accepted: t('ACCEPTED'),
  rejected: t('REJECTED'),
  withdrawn: t('WITHDRAWN'),
  superseded: t('SUPERSEDED'),
  revised: t('REVISED'),
};

/** Kept with the decision, so English; shown in the reader's language. */
const RECORDED_BY_STAFF = msg('Recorded by staff');

/** What the module noted itself is translated; what a person wrote stays as written. */
function noteOf(ev: Detail['events'][number]): string {
  const written = (ev.event === 'accepted' || ev.event === 'rejected' || ev.event === 'withdrawn') && ev.note !== RECORDED_BY_STAFF;
  return ev.note === null ? '' : written ? ev.note : said(ev.note);
}

const FOLLOWUP_LABELS = { ordered: t('ORDERED'), billed: t('BILLED'), bill_withdrawn: t('INVOICE WITHDRAWN') } as const;

export function OfferDetail({ id, onBack, onEdit, onOpen, onAuthLost }: Props) {
  const [offer, setOffer] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [reason, setReason] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setOffer(await api.offerDetail(id));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load offer'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setActionError('');
    try {
      await action();
      after?.();
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setActionError(err instanceof Error ? err.message : t('Request failed'));
    } finally {
      setBusy(false);
    }
  }

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!offer) return <div className="boot mono">{t('LOADING…')}</div>;

  const isDraft = offer.status === 'draft';
  const canDecide = offer.status === 'sent'; // not expired (derived), not decided
  const canWithdraw = offer.status === 'sent';
  // A decided offer is final (the server refuses too): revising an accepted
  // one would let its revision be accepted and invoiced a second time.
  const canRevise = offer.status === 'sent' || offer.status === 'expired';
  const publicUrl =
    offer.public_path !== null ? `${window.location.origin}${offer.public_path}` : null;

  async function copyLink() {
    if (!publicUrl) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setActionError(t('Could not copy — select the link and copy it manually.'));
    }
  }

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL OFFERS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ OFF.01 · SALES')}</div>
          <h1 className="resource__title">{offer.number ?? t('Draft #{id}', { id: offer.id })}</h1>
          <p className="resource__desc">
            {offer.title} · {offer.customer_name}
            {offer.valid_until && <> {t('· valid until {date}', { date: fmtDate(offer.valid_until) })}</>}
            {' · '}
            <StatusBadge status={offer.status} />
          </p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={offerPdfUrl(offer.id)} target="_blank" rel="noreferrer">
            {t('PDF ↓')}
          </a>
          {isDraft && (
            <>
              <Can>
                <button className="btn btn--ghost" onClick={() => onEdit(offer.id)}>
                  {t('EDIT')}
                </button>
              </Can>
              <Can>
                <button
                  className="btn btn--ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('Delete this draft? Drafts have no number, so nothing is lost.'))) {
                      void run(() => api.deleteDraft(offer.id), onBack);
                    }
                  }}
                >
                  {t('DELETE')}
                </button>
              </Can>
              <Can>
                <button
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('Send this offer to {customer} over {amount}? It gets its number and can no longer be changed — only revised or withdrawn.', { customer: offer.customer_name, amount: fmtEur(offer.gross_cents) }))) {
                      void run(() => api.send(offer.id));
                    }
                  }}
                >
                  {t('SEND — ASSIGN NUMBER →')}
                </button>
              </Can>
            </>
          )}
          {canWithdraw && (
            <Can>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setWithdrawing(true)}>
                {t('WITHDRAW')}
              </button>
            </Can>
          )}
          {canRevise && (
            <Can>
              <button
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setActionError('');
                  api
                    .revise(offer.id)
                    .then((rev) => onOpen(rev.id))
                    .catch((err: unknown) => {
                      if (err instanceof ApiError && err.status === 401) onAuthLost();
                      else setActionError(err instanceof Error ? err.message : t('Request failed'));
                    })
                    .finally(() => setBusy(false));
                }}
              >
                {t('CREATE REVISION')}
              </button>
            </Can>
          )}
          {canDecide && (
            <>
              <Can>
                <button
                  className="btn btn--danger"
                  disabled={busy}
                  onClick={() => void run(() => api.reject(offer.id, RECORDED_BY_STAFF))}
                >
                  {t('MARK REJECTED')}
                </button>
              </Can>
              <Can>
                <button
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => void run(() => api.accept(offer.id, RECORDED_BY_STAFF))}
                >
                  {t('MARK ACCEPTED')}
                </button>
              </Can>
            </>
          )}
        </div>
      </div>

      {actionError && <div className="resource__error mono" role="alert">{actionError}</div>}

      {offer.supersedes_number && (
        <div className="resource__notice mono">
          {tx('REVISION OF {number}', {
            number: (
              <button className="linklike" onClick={() => offer.supersedes_id && onOpen(offer.supersedes_id)}>
                {offer.supersedes_number}
              </button>
            ),
          })}
        </div>
      )}
      {offer.revision_draft_id !== null && (
        <div className="resource__notice mono">
          {tx('{revision} — until it is sent, the customer can still accept this offer.', {
            revision: (
              <button className="linklike" onClick={() => offer.revision_draft_id && onOpen(offer.revision_draft_id)}>
                {t('REVISION IN PREPARATION')}
              </button>
            ),
          })}
        </div>
      )}
      {offer.superseded_by_number && (
        <div className="resource__notice mono">
          {tx('SUPERSEDED BY {number} — this offer keeps its number for the record.', {
            number: (
              <button className="linklike" onClick={() => offer.superseded_by_id && onOpen(offer.superseded_by_id)}>
                {offer.superseded_by_number}
              </button>
            ),
          })}
        </div>
      )}

      {publicUrl && (offer.status === 'sent' || offer.status === 'expired') && (
        <>
          <div className="section-title mono">{t('CUSTOMER ACCEPTANCE LINK')}</div>
          <p className="resource__desc" style={{ marginTop: 0 }}>
            {t('This is the link you email the customer. It lets them view the offer and accept or reject it — no login.')}
          </p>
          <div className="linkbox">
            <span className="linkbox__url">{publicUrl}</span>
            <button className="rowbtn mono" onClick={() => void copyLink()}>
              {copied ? t('COPIED') : t('COPY')}
            </button>
            <a className="rowbtn mono" href={publicUrl} target="_blank" rel="noreferrer">
              {t('OPEN ↗')}
            </a>
          </div>
        </>
      )}

      <div className="stat-row" style={{ marginTop: 24 }}>
        <div className="stat">
          <div className="stat__label mono">{t('NET')}</div>
          <div className="stat__value">{fmtEur(offer.net_cents)}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('VAT')}</div>
          <div className="stat__value">{fmtEur(offer.vat_cents)}</div>
        </div>
        <div className="stat stat--total">
          <div className="stat__label mono">{t('GROSS')}</div>
          <div className="stat__value">{fmtEur(offer.gross_cents)}</div>
        </div>
        {offer.discount_cents > 0 && (
          <div className="stat">
            <div className="stat__label mono">{t('DISCOUNTS')}</div>
            <div className="stat__value">{fmtEur(offer.discount_cents)}</div>
          </div>
        )}
      </div>

      {offer.intro && (
        <>
          <div className="section-title mono">{t('INTRODUCTION')}</div>
          <p className="resource__desc" style={{ marginTop: 0 }}>{offer.intro}</p>
        </>
      )}

      <div className="section-title mono">{t('LINE ITEMS')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('POS')}</th>
              <th className="mono">{t('DESCRIPTION')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('QTY')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('UNIT PRICE')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('DISC')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('VAT')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('NET')}</th>
            </tr>
          </thead>
          <tbody>
            {offer.lines.map((line) => (
              <tr key={line.id}>
                <td className="mono table__id">{line.position}</td>
                <td>{line.description}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtQty(line.quantity)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(line.unit_price_cents)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>
                  {line.discount_percent > 0 ? `${fmtQty(line.discount_percent)}%` : '—'}
                </td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtRate(line.vat_rate)}%</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(line.net_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="section-title mono">{t('VAT SUMMARY')}</div>
      <div className="totals">
        {offer.discount_cents > 0 && (
          <>
            <div className="totals__row mono">
              <span>{t('SUBTOTAL')}</span>
              <span className="table__num">{fmtEur(offer.net_cents + offer.discount_cents)}</span>
            </div>
            <div className="totals__row totals__row--discount mono">
              <span>{t('LINE DISCOUNTS')}</span>
              <span className="table__num">{fmtEur(-offer.discount_cents)}</span>
            </div>
          </>
        )}
        <div className="totals__row mono">
          <span>{t('NET')}</span>
          <span className="table__num">{fmtEur(offer.net_cents)}</span>
        </div>
        {offer.vat_breakdown
          .filter((r) => r.rate > 0)
          .map((r) => (
            <div key={r.rate} className="totals__row mono">
              <span>
                {t('{rate}% OF {amount}', { rate: fmtRate(r.rate), amount: fmtEur(r.base_cents) })}
              </span>
              <span className="table__num">{fmtEur(r.vat_cents)}</span>
            </div>
          ))}
        <div className="totals__row totals__row--gross mono">
          <span>{t('GROSS')}</span>
          <span className="table__num">{fmtEur(offer.gross_cents)}</span>
        </div>
      </div>

      {offer.terms && (
        <>
          <div className="section-title mono">{t('TERMS')}</div>
          <p className="resource__desc" style={{ marginTop: 0 }}>{offer.terms}</p>
        </>
      )}

      <div className="section-title mono">{t('STATUS TIMELINE')}</div>
      <div className="timeline">
        {offer.events.map((ev) => (
          <div key={ev.id} className="timeline__row">
            <span className="timeline__event">{EVENT_LABELS[ev.event] ?? ev.event.toUpperCase()}</span>
            <span className="timeline__actor">{ev.actor === 'customer' ? t('CUSTOMER') : ev.actor.toUpperCase()}</span>
            <span className="timeline__note">{noteOf(ev)}</span>
            <span className="timeline__when">{fmtDateTime(ev.created_at)}</span>
          </div>
        ))}
        {offer.followups.map((f) => (
          <div key={`${f.kind}:${f.reference}`} className="timeline__row">
            <span className="timeline__event">{FOLLOWUP_LABELS[f.kind]}</span>
            <span className="timeline__actor">{f.actor.toUpperCase()}</span>
            <span className="timeline__note">{f.reference.replace(/^mod-(\d+)[a-z-]*:/, 'MOD-$1 · ')}</span>
            <span className="timeline__when">{fmtDateTime(f.created_at)}</span>
          </div>
        ))}
      </div>

      {withdrawing && (
        <Modal onClose={() => setWithdrawing(false)}>
          <form
            className="modal__card"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => api.withdraw(offer.id, reason), () => setWithdrawing(false));
            }}
          >
            <div className="modal__eyebrow mono">{t('WITHDRAW {number}', { number: offer.number })}</div>
            <h2 className="modal__title">{t('Withdraw offer')}</h2>
            <p className="resource__desc" style={{ marginBottom: 16 }}>
              {t('The number {number} is kept forever — withdrawal is a status plus an audit event. To send a changed version, create a revision instead.', { number: offer.number })}
            </p>
            <label className="field" style={{ marginBottom: 20 }}>
              <span className="field__label mono">{t('REASON')}</span>
              <input className="field__input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
            </label>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setWithdrawing(false)}>
                {t('KEEP OFFER')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy}>
                {t('WITHDRAW OFFER →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
