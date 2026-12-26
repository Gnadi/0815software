import { useCallback, useEffect, useState } from 'react';
import { NEXT_STATUS, type OrderDetail } from '../../shared/types';
import { admin, ApiError } from '../api';
import { fmtDateTime, fmtEur } from '../format';
import { OrderMoney } from './OrderMoney';
import { ORDER_LABELS, StatusBadge, PaymentBadge } from './StatusBadge';
import { fmtRate } from '../../shared/vat';
import { said, t } from '../i18n';

export function OrderDetailAdmin({
  id,
  onBack,
  onAuthLost,
}: {
  id: number;
  onBack: () => void;
  onAuthLost: () => void;
}) {
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setOrder(await admin.order(id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(t('Could not load the order'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(action: () => Promise<OrderDetail>) {
    setBusy(true);
    setError('');
    try {
      setOrder(await action());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setError(err instanceof ApiError ? err.message : t('Action failed'));
    } finally {
      setBusy(false);
    }
  }

  if (!order) {
    return (
      <section>
        <button className="backlink mono" onClick={onBack}>{t('← ORDERS{#shop}')}</button>
        {error && <div className="resource__error mono" role="alert">{error}</div>}
      </section>
    );
  }

  const next = NEXT_STATUS[order.status];
  // A paid order is refused by the server until the money went back.
  const cancellable = (order.status === 'placed' || order.status === 'confirmed') && order.payment_status !== 'paid';

  return (
    <section>
      <button className="backlink mono" onClick={onBack}>{t('← ORDERS{#shop}')}</button>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('ORDER{#shop}')}</p>
          <h1 className="resource__title">{order.ref}</h1>
          <p className="resource__desc">
            {order.company && <>{order.company} · </>}
            {order.customer_name} · {order.email} · {t('placed {time}', { time: fmtDateTime(order.created_at) })}
          </p>
          {order.buyer && (
            <p className="resource__desc">
              {order.buyer === 'business' ? t('Ordered as a business') : t('Ordered as a consumer')}
              {order.vat_id && <> {t('· VAT ID {vat_id}', { vat_id: order.vat_id })}</>}
            </p>
          )}
          <p className="resource__desc">
            <StatusBadge status={order.status} /> <PaymentBadge status={order.payment_status} refunded={order.refunded_cents} />
          </p>
        </div>
        <div className="resource__actions">
          {next && (
            <button
              className="btn btn--primary"
              disabled={busy}
              onClick={() => void act(() => admin.setStatus(order.id, next))}
            >
              {t('MARK {status} →', { status: ORDER_LABELS[next] })}
            </button>
          )}
          {order.payment_status !== 'paid' && order.status !== 'cancelled' && (
            <button
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void act(() => admin.markPaid(order.id))}
            >
              {t('MARK PAID')}
            </button>
          )}
          {cancellable && (
            <button
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => void act(() => admin.cancelOrder(order.id))}
            >
              {t('CANCEL + RESTOCK')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {order.withdrawals.map((w) => (
        <div key={w.id} className="keepbox">
          <p className="keepbox__title mono">
            {t('WITHDRAWN {time}', { time: fmtDateTime(w.received_at) })}{w.handled_at && <> · {t('HANDLED BY {person}', { person: w.handled_by })}</>}
          </p>
          <p className="keepbox__hint">{w.name}: {w.scope || t('the whole order')}</p>
        </div>
      ))}
      <OrderMoney order={order} onChange={setOrder} onAuthLost={onAuthLost} />

      <h2 className="section-title mono">{t('SHIPPING ADDRESS')}</h2>
      <p className="address">{order.company ? `${order.company}\n` : ''}{order.address}</p>

      <h2 className="section-title mono">{t('LINES (PRICES SNAPSHOTTED AT CHECKOUT)')}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">#</th>
              <th className="mono">{t('SKU')}</th>
              <th className="mono">{t('PRODUCT')}</th>
              <th className="mono">{t('QTY')}</th>
              <th className="mono">{t('UNIT PRICE')}</th>
              <th className="mono">{t('VAT')}</th>
              <th className="mono">{t('LINE TOTAL')}</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line) => (
              <tr key={line.id}>
                <td className="table__id mono">{line.position}</td>
                <td className="table__id mono">{line.sku}</td>
                <td>{line.name}</td>
                <td className="table__num mono">{line.quantity}</td>
                <td className="table__num mono">{fmtEur(line.unit_price_cents)}</td>
                <td className="table__num mono">{fmtRate(line.vat_rate)}%</td>
                <td className="table__num mono">{fmtEur(line.line_gross_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="totals">
        {order.shipping_cents > 0 && (
          <div className="totals__row mono"><span>{t('INCL. SHIPPING')}</span><span>{fmtEur(order.shipping_cents)}</span></div>
        )}
        {order.vat_breakdown.map((r) => (
          <div key={r.rate} className="totals__row mono">
            <span>{t('{rate}% VAT (ON {amount})', { rate: fmtRate(r.rate), amount: fmtEur(r.gross_cents) })}</span>
            <span>{fmtEur(r.vat_cents)}</span>
          </div>
        ))}
        <div className="totals__row mono">
          <span>{t('NET')}</span>
          <span>{fmtEur(order.net_cents)}</span>
        </div>
        <div className="totals__row totals__row--gross mono">
          <span>{t('TOTAL')}</span>
          <span>{fmtEur(order.gross_cents)}</span>
        </div>
        {order.refunded_cents > 0 && (
          <div className="totals__row mono"><span>{t('GIVEN BACK')}</span><span>{fmtEur(order.refunded_cents)}</span></div>
        )}
      </div>

      <h2 className="section-title mono">{t('HISTORY')}</h2>
      <div className="timeline">
        {order.events.map((event) => (
          <div key={event.id} className="timeline__row">
            <span className="timeline__at mono">{fmtDateTime(event.at)}</span>
            <StatusBadge status={event.status} />
            {event.note && <span className="table__id mono">{said(event.note)}</span>}
            <span className="table__id mono">{said(event.actor)}</span>
          </div>
        ))}
        {order.paid_at && (
          <div className="timeline__row">
            <span className="timeline__at mono">{fmtDateTime(order.paid_at)}</span>
            <span className="badge mono pay--paid">{t('PAID')}</span>
            {order.paid_by && <span className="table__id mono">{said(order.paid_by)}</span>}
          </div>
        )}
      </div>
    </section>
  );
}
