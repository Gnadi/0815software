import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { OrderDetail, OrderPayment } from '../../shared/types';
import { admin, ApiError } from '../api';
import { fmtDateTime, fmtEur } from '../format';

/**
 * What came in for an order and what went back: its online payments, the
 * refunds on record, and the form that records one or takes a mistaken PAID off.
 */
export function OrderMoney({ order, onChange, onAuthLost }: { order: OrderDetail; onChange: (order: OrderDetail) => void; onAuthLost: () => void }) {
  const [payments, setPayments] = useState<OrderPayment[]>([]);
  const [open, setOpen] = useState<'refund' | 'correction' | null>(null);
  const [date, setDate] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => d.message)].join(' — ') : 'Action failed');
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
      if (!done) setNote('Asked for. It appears here once the payment provider has carried it out.');
      setOpen(null);
      if (next) onChange(next);
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const next = await admin.refund(order.id, { kind: open!, reference, ...(open === 'refund' && date ? { date } : {}) });
      return { done: true, order: next };
    });
  }

  const pending = payments.some((p) => p.refund_by !== null && p.status === 'succeeded');

  return (
    <>
      {order.payment_status === 'paid' && (
        <div className="cart__actions cart__actions--start">
          {order.paid_online ? (
            <button
              className="btn btn--ghost"
              disabled={busy || pending}
              onClick={() => {
                if (!window.confirm(`Send ${fmtEur(order.gross_cents)} back to the customer?`)) return;
                void run(async () => {
                  const next = await admin.refund(order.id, { kind: 'refund' });
                  return { done: next.payment_status === 'refunded', order: next };
                });
              }}
            >
              {pending ? 'REFUND UNDER WAY…' : `REFUND ${fmtEur(order.gross_cents)}`}
            </button>
          ) : (
            <>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setOpen('refund')}>RECORD REFUND</button>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setOpen('correction')}>UNDO PAID</button>
            </>
          )}
        </div>
      )}
      {open && (
        <form className="checkout" onSubmit={submit}>
          <p className="checkout__line">
            {open === 'refund'
              ? `You have sent ${fmtEur(order.gross_cents)} back. This records it; it moves no money.`
              : 'No money came in: the order was marked paid by mistake and goes back to unpaid.'}
          </p>
          {open === 'refund' && (
            <label className="field">
              <span className="field__label mono">SENT ON (EMPTY: TODAY)</span>
              <input className="field__input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
          )}
          <label className="field">
            <span className="field__label mono">{open === 'refund' ? 'BANK REFERENCE' : 'WHY'} <span className="field__req">*</span></span>
            <input className="field__input" value={reference} onChange={(e) => setReference(e.target.value)} required maxLength={200} autoFocus />
          </label>
          <div className="cart__actions">
            <button className="btn btn--ghost" type="button" onClick={() => setOpen(null)}>CANCEL</button>
            <button className="btn btn--primary" type="submit" disabled={busy}>{open === 'refund' ? 'RECORD REFUND' : 'UNDO PAID'}</button>
          </div>
        </form>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {note && <p className="checkout__line" role="status">{note}</p>}

      {(payments.length > 0 || order.refunds.length > 0) && (
        <>
          <h2 className="section-title mono">MONEY</h2>
          <div className="timeline">
            {payments.map((p) => (
              <div key={p.public_id} className="timeline__row">
                <span className="timeline__at mono">{fmtDateTime(p.started_at)}</span>
                <span className="table__id mono">ONLINE {fmtEur(p.amount_cents)} · {p.status.replaceAll('_', ' ').toUpperCase()} · {p.public_id}</span>
                {p.problem && <span className="field__error mono" role="alert">{p.problem}</span>}
                {p.problem && p.status === 'succeeded' && (
                  <button
                    className="rowbtn mono"
                    disabled={busy || p.refund_by !== null}
                    onClick={() => void run(async () => ({ done: (await admin.refundPayment(order.id, p.public_id)).payments.some((q) => q.public_id === p.public_id && q.status === 'refunded') }))}
                  >
                    {p.refund_by ? 'REFUND UNDER WAY…' : 'REFUND'}
                  </button>
                )}
              </div>
            ))}
            {order.refunds.map((r) => (
              <div key={`r${r.id}`} className="timeline__row">
                <span className="timeline__at mono">{r.refunded_on}</span>
                <span className="table__id mono">
                  {r.kind === 'refund' ? `REFUNDED ${fmtEur(r.amount_cents)}` : 'PAID TAKEN OFF'} · {r.reference} · {r.actor}
                  {' '}(PAID {fmtDateTime(r.paid_at)}{r.paid_by ? ` · ${r.paid_by}` : ''})
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
