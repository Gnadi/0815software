import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { OrderDetail, OrderPayment, OrderRefund } from '../../shared/types';
import { admin, ApiError } from '../api';
import { fmtDate, fmtDateTime, fmtEur } from '../format';
import { centsToInput, parseEurToCents } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { said, t } from '../i18n';

const REFUND_LABEL: Record<OrderRefund['kind'], (amount: string) => string> = {
  refund: (amount) => t('REFUNDED {amount}', { amount }),
  partial: (amount) => t('PARTLY REFUNDED: {amount}', { amount }),
  returned: (amount) => t('REFUND CAME BACK: {amount}', { amount }),
  correction: () => t('PAID TAKEN OFF'),
};

/** PS-08's words for where an online payment stands; one it adds later is shown as it came. */
const ONLINE_LABEL: Record<string, string> = {
  requires_payment: t('NOT PAID YET'),
  processing: t('UNDER WAY'),
  succeeded: t('PAID'),
  partially_refunded: t('PARTLY REFUNDED'),
  refunded: t('REFUNDED'),
  failed: t('FAILED'),
  canceled: t('BROKEN OFF'),
};

/**
 * What came in for an order and what went back: its online payments, the
 * refunds on record, and the form that records one or takes a mistaken PAID off.
 */
export function OrderMoney({ order, onChange, onAuthLost }: { order: OrderDetail; onChange: (order: OrderDetail) => void; onAuthLost: () => void }) {
  const [payments, setPayments] = useState<OrderPayment[]>([]);
  const [open, setOpen] = useState<'refund' | 'correction' | null>(null);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => d.message)].join(' — ') : t('Action failed'));
    },
    [onAuthLost],
  );
  const load = useCallback(() => admin.orderPayments(order.id).then((r) => setPayments(r.payments)).catch(fail), [order.id, fail]);
  useEffect(() => {
    void load();
  }, [load, order]);

  async function run(action: () => Promise<{ done: boolean; order?: OrderDetail }>) {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const { done, order: next } = await action();
      if (!done) setNote(t('Asked for. It appears here once the payment provider has carried it out.'));
      setOpen(null);
      if (next) onChange(next);
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const left = order.gross_cents - order.refunded_cents;
  const start = (kind: 'refund' | 'correction') => {
    setAmount(centsToInput(left));
    setReference('');
    setDate('');
    setOpen(kind);
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      if (open === 'correction') return { done: true, order: await admin.refund(order.id, { kind: 'correction', reference }) };
      const cents = parseEurToCents(amount)!;
      const next = await admin.refund(order.id, {
        kind: 'refund',
        amount_cents: cents,
        expected_refunded_cents: order.refunded_cents,
        ...(order.paid_online ? {} : { reference, ...(date ? { date } : {}) }),
      });
      return { done: next.payment_status === 'refunded' || next.refunded_cents === order.refunded_cents + cents, order: next };
    });
  }

  const pending = payments.some((p) => p.booked && (p.refund_by !== null || p.refund_pending_cents > 0));

  return (
    <>
      {order.payment_status === 'paid' && (
        <div className="cart__actions cart__actions--start">
          <button className="btn btn--ghost" disabled={busy || pending} onClick={() => start('refund')}>
            {pending ? t('REFUND UNDER WAY…') : order.paid_online ? t('REFUND…') : t('RECORD REFUND…')}
          </button>
          {!order.paid_online && order.refunded_cents === 0 && (
            <button className="btn btn--ghost" disabled={busy} onClick={() => start('correction')}>{t('UNDO PAID')}</button>
          )}
        </div>
      )}
      {open && (
        <form className="checkout" onSubmit={submit}>
          <p className="checkout__line">
            {open === 'refund'
              ? order.paid_online
                ? t('The payment provider sends this back to the customer.')
                : t('You have sent this back. It is recorded here; no money moves.')
              : t('No money came in: the order was marked paid by mistake and goes back to unpaid.')}
          </p>
          {open === 'refund' && (
            <label className="field">
              <span className="field__label mono">{t('AMOUNT (€, AT MOST {left})', { left: fmtEur(left) })} <span className="field__req">*</span></span>
              <DecimalInput money value={amount} onText={setAmount} required autoFocus />
            </label>
          )}
          {open === 'refund' && !order.paid_online && (
            <label className="field">
              <span className="field__label mono">{t('SENT ON (EMPTY: TODAY)')}</span>
              <input className="field__input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          )}
          {(open === 'correction' || !order.paid_online) && (
            <label className="field">
              <span className="field__label mono">{open === 'refund' ? t('BANK REFERENCE') : t('WHY')} <span className="field__req">*</span></span>
              <input className="field__input" value={reference} onChange={(e) => setReference(e.target.value)} required maxLength={200} autoFocus={open === 'correction'} />
            </label>
          )}
          <div className="cart__actions">
            <button className="btn btn--ghost" type="button" onClick={() => setOpen(null)}>{t('CANCEL')}</button>
            <button className="btn btn--primary" type="submit" disabled={busy}>{open === 'correction' ? t('UNDO PAID') : order.paid_online ? t('SEND BACK') : t('RECORD REFUND')}</button>
          </div>
        </form>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {note && <p className="checkout__line" role="status">{note}</p>}

      {(payments.length > 0 || order.refunds.length > 0) && (
        <>
          <h2 className="section-title mono">{t('MONEY')}</h2>
          <div className="timeline">
            {payments.map((p) => (
              <div key={p.public_id} className="timeline__row">
                <span className="timeline__at mono">{fmtDateTime(p.started_at)}</span>
                <span className="table__id mono">{t('ONLINE {amount}', { amount: fmtEur(p.amount_cents) })} · {ONLINE_LABEL[p.status] ?? p.status.replaceAll('_', ' ').toUpperCase()} · {p.public_id}</span>
                {p.problem && <span className="field__error mono" role="alert">{said(p.problem)}</span>}
                {p.problem && p.status === 'succeeded' && (
                  <button
                    className="rowbtn mono"
                    disabled={busy || p.refund_by !== null}
                    onClick={() => void run(async () => ({ done: (await admin.refundPayment(order.id, p.public_id)).payments.some((q) => q.public_id === p.public_id && q.status === 'refunded') }))}
                  >
                    {p.refund_by ? t('REFUND UNDER WAY…') : t('REFUND')}
                  </button>
                )}
              </div>
            ))}
            {order.refunds.map((r) => (
              <div key={`r${r.id}`} className="timeline__row">
                <span className="timeline__at mono">{fmtDate(r.refunded_on)}</span>
                <span className="table__id mono">
                  {REFUND_LABEL[r.kind](fmtEur(r.amount_cents))} · {r.reference} · {said(r.actor)}
                  {' '}({t('PAID {time}', { time: fmtDateTime(r.paid_at) })}{r.paid_by ? ` · ${said(r.paid_by)}` : ''})
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
