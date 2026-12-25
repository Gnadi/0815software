import { useCallback, useEffect, useState } from 'react';
import type { ClaimDetail, ExpenseClaim } from '../../../shared/expense-types';
import { api, ApiError, expensesCsvUrl, receiptFileUrl } from '../../api';
import { fmtEur } from '../../format';
import { CATEGORY_LABEL, ClaimBadge, fmtKm, fmtLocal } from './common';
import { Pager, usePagedList, type PageRequest } from '../../paging';
import { fmtDate, fmtDateTime } from '../../when';
import { t, tn } from '../../i18n';
import { claimTitle } from '../../../shared/claim-title';

/**
 * Claims: one's own, and — for `manage` — the office's desk: what is to be
 * decided, what is approved and waits to be paid. Nobody is offered a
 * decision on their own claim; the server refuses it anyway (mayDecide).
 */

interface Props {
  scope: 'mine' | 'office';
  /** From a link: the claim to open. */
  openId?: number;
  onAuthLost: () => void;
}

const EVENT_LABEL: Record<string, string> = {
  submitted: t('Submitted'),
  approved: t('Approved{#claim}'),
  rejected: t('Returned'),
  withdrawn: t('Withdrawn'),
  handed_over: t('Handed to invoicing'),
  paid: t('Paid'),
  payment_returned: t('Payment sent back by the bank'),
};

export function ClaimsPanel({ scope, openId, onAuthLost }: Props) {
  const [toDecide, setToDecide] = useState<ExpenseClaim[]>([]);
  const [status, setStatus] = useState(scope === 'office' ? 'approved' : '');
  const [open, setOpen] = useState<ClaimDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed'));
    },
    [onAuthLost],
  );

  // One's own claims, or the office's list by status: a page at a time.
  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      if (scope === 'mine') {
        const me = await api.me();
        if (!me.employee_id) return { items: [], total: 0 };
        const list = await api.claims({ employee_id: me.employee_id }, page, signal);
        return { items: list.claims, total: list.total };
      }
      const list = await api.claims({ status: status || undefined }, page, signal);
      return { items: list.claims, total: list.total };
    },
    [scope, status],
  );
  const page = usePagedList<ExpenseClaim>(fetchPage, `${scope}:${status}`, handle);
  const claims = page.items ?? [];

  const loadToDecide = useCallback(async () => {
    if (scope !== 'office') return;
    try {
      setToDecide((await api.claims({ to_decide: true })).claims);
      setError('');
    } catch (err) {
      handle(err);
    }
  }, [scope, handle]);

  useEffect(() => {
    void loadToDecide();
  }, [loadToDecide]);

  useEffect(() => {
    if (openId !== undefined) void api.claim(openId).then(setOpen, handle);
  }, [openId, handle]);

  const load = useCallback(async () => {
    await Promise.all([loadToDecide(), page.reload()]);
  }, [loadToDecide, page.reload]);

  async function act(work: () => Promise<ClaimDetail>) {
    setBusy(true);
    try {
      const detail = await work();
      setOpen(detail);
      await load();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  const row = (c: ExpenseClaim) => (
    <button key={c.id} type="button" className={`item item--button ${open?.claim.id === c.id ? 'is-open' : ''}`} onClick={() => void api.claim(c.id).then(setOpen, handle)}>
      <div className="item__main">
        <div>
          <span className="mono table__id">{c.number}</span> {claimTitle(c.title, t, fmtDate)}
        </div>
        <div className="mono item__meta">
          {scope === 'office' ? `${c.employee_name} · ` : ''}
          {fmtDate(c.submitted_at)} · {tn(c.counts.trips + c.counts.mileage + c.counts.receipts, '{n} ITEM', '{n} ITEMS')}
          {c.handed_over_ref ? ` · ${c.handed_over_ref}` : ''}
        </div>
      </div>
      <ClaimBadge status={c.status} />
      <div className="item__amount mono">{fmtEur(c.totals.total_cents)}</div>
    </button>
  );

  return (
    <div className="claims">
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="claims__list">
        {scope === 'office' && (
          <>
            <div className="section-title mono">{t('TO DECIDE · {count}', { count: toDecide.length })}</div>
            {toDecide.length === 0 && <div className="table__empty mono">{t('Nothing waits for a decision.')}</div>}
            {toDecide.map(row)}
            <div className="toolbar">
              <select aria-label={t('Status')} className="field__input field__input--narrow" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="approved">{t('Approved{#claim}')}</option>
                <option value="paid">{t('Paid')}</option>
                <option value="submitted">{t('Submitted')}</option>
                <option value="rejected">{t('Returned')}</option>
                <option value="withdrawn">{t('Withdrawn')}</option>
                <option value="">{t('All')}</option>
              </select>
              {status === 'approved' && (
                <a className="btn btn--sm" href={expensesCsvUrl('approved')}>
                  {t('PAYROLL CSV ↓')}
                </a>
              )}
            </div>
          </>
        )}
        {scope === 'mine' && claims.length === 0 && <div className="table__empty mono">{t('No claims yet.')}</div>}
        {claims.map(row)}
        <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
      </div>

      {open && (
        <div className="claims__detail">
          <div className="section-title mono">
            {open.claim.number} · <ClaimBadge status={open.claim.status} />
          </div>
          <h2 className="claims__title">{claimTitle(open.claim.title, t, fmtDate)}</h2>
          <div className="mono item__meta">
            {open.claim.employee_name} · {open.claim.per_diem_mode === '24h' ? t('PER DIEM BY 24 HOURS') : t('PER DIEM BY CALENDAR DAY')}
            {open.claim.payout_mode ? ` · ${open.claim.payout_mode === 'payroll' ? t('PAID WITH THE SALARY') : t('PAID BY TRANSFER')}` : ''}
          </div>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">{t('PER DIEM + NIGHTS')}</div>
              <div className="stat__value">{fmtEur(open.claim.totals.per_diem_cents + open.claim.totals.nights_cents)}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('MILEAGE')}</div>
              <div className="stat__value">{fmtEur(open.claim.totals.mileage_cents)}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('RECEIPTS')}</div>
              <div className="stat__value">{fmtEur(open.claim.totals.receipts_cents)}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('TOTAL')}</div>
              <div className="stat__value">{fmtEur(open.claim.totals.total_cents)}</div>
            </div>
          </div>

          <div className="itemlist">
            {open.trips.map((trip) => (
              <div key={`t${trip.id}`} className="item">
                <div className="item__main">
                  <div>
                    {t('Trip · {destination}', { destination: trip.destination })}
                    {trip.country ? ` (${trip.country})` : ''} — {trip.purpose}
                  </div>
                  <div className="mono item__meta">
                    {fmtLocal(trip.start_local)} – {fmtLocal(trip.end_local)} ·{' '}
                    {trip.periods.map((p) => `${p.twelfths}/12${p.meals ? ` −${tn(p.meals, '{n} meal', '{n} meals')}` : ''}`).join(', ')}
                    {trip.nights_flat ? ` · ${trip.nights_flat} × ${fmtEur(trip.night_rate_cents)}` : ''}
                  </div>
                </div>
                <div className="item__amount mono">{fmtEur(trip.total_cents)}</div>
              </div>
            ))}
            {open.mileage.map((m) => (
              <div key={`m${m.id}`} className="item">
                <div className="item__main">
                  <div>
                    {t('Drive · {from} – {to}', { from: m.from_place, to: m.to_place })} — {m.purpose}
                  </div>
                  <div className="mono item__meta">
                    {fmtDate(m.travel_date)} · {fmtKm(m.km_tenths)} × {fmtEur(m.rate_cents)}
                    {m.passengers ? ` + ${m.passengers} × ${fmtEur(m.passenger_rate_cents)}` : ''}
                  </div>
                </div>
                <div className="item__amount mono">{fmtEur(m.amount_cents)}</div>
              </div>
            ))}
            {open.receipts.map((r) => (
              <div key={`r${r.id}`} className="item">
                <div className="item__main">
                  <div>
                    {r.merchant} · {CATEGORY_LABEL[r.category]}
                  </div>
                  <div className="mono item__meta">
                    {[
                      fmtDate(r.receipt_date),
                      ...(r.rksv ? [t('TILL {till} NO. {number}', { till: r.rksv.cashbox_id, number: r.rksv.receipt_id })] : []),
                      ...(r.rksv?.signature_failed ? [t('SIGNATURE DEVICE DOWN')] : []),
                      ...(r.vat_cents !== null ? [t('VAT {amount}', { amount: fmtEur(r.vat_cents) })] : []),
                      ...(r.paid_by === 'company' ? [t('COMPANY CARD')] : []),
                    ].join(' · ')}
                    {r.file && (
                      <>
                        {' · '}
                        <a href={receiptFileUrl(r.id)} target="_blank" rel="noreferrer">
                          {t('PICTURE ↗')}
                        </a>
                      </>
                    )}
                  </div>
                </div>
                <div className="item__amount mono">{fmtEur(r.reimbursable_cents)}</div>
              </div>
            ))}
          </div>

          <div className="section-title mono">{t('HISTORY')}</div>
          <div className="itemlist">
            {open.events.map((e, i) => (
              <div key={i} className="item">
                <div className="item__main">
                  <div>
                    {EVENT_LABEL[e.type] ?? e.type} · {e.actor}
                  </div>
                  <div className="mono item__meta">
                    {fmtDateTime(e.at)}
                    {e.note ? ` · ${e.note}` : ''}
                  </div>
                </div>
                <div className="item__amount mono">{fmtEur(e.total_cents)}</div>
              </div>
            ))}
          </div>
          {scope === 'office' && (
            <div className="mono item__meta">
              {open.bank_account ? t('PAID TO: {account}', { account: `${open.bank_account.holder} · ${open.bank_account.iban_masked}` }) : t('PAID TO: NO BANK ACCOUNT ON FILE')}
            </div>
          )}

          <div className="claims__actions">
            {open.claim.can_decide && (
              <>
                <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act(() => api.approveClaim(open.claim.id, null))}>
                  {t('APPROVE')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    const note = window.prompt(t('Why is it returned? The person reads this.'));
                    if (note && note.trim()) void act(() => api.rejectClaim(open.claim.id, note.trim()));
                  }}
                >
                  {t('RETURN')}
                </button>
              </>
            )}
            {open.claim.can_withdraw && (
              <button type="button" className="btn" disabled={busy} onClick={() => window.confirm(t('Withdraw this claim? Its items become free again.')) && void act(() => api.withdrawClaim(open.claim.id))}>
                {t('WITHDRAW')}
              </button>
            )}
            {open.claim.can_mark_paid && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                title={open.claim.payout_mode === 'invoicing' ? t('Normally the invoicing module says so; mark it here only if it was paid another way') : undefined}
                onClick={() => {
                  const reference = window.prompt(t('Paid with — e.g. "Payroll 10/2026" (optional)'), '');
                  if (reference !== null) void act(() => api.markClaimPaid(open.claim.id, reference.trim() || null));
                }}
              >
                {t('MARK PAID')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
