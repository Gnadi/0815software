import { useEffect, useState } from 'react';
import { WITHDRAW_BUTTON } from '../../shared/legal';
import type { GuestOrder, ShopConfig } from '../../shared/types';
import { ApiError, shop } from '../api';
import { fmtDateTime, fmtEur } from '../format';
import { StatusBadge, PaymentBadge } from './StatusBadge';
import { fmtRate } from '../../shared/vat';
import { t, tx, verbatim } from '../i18n';

/**
 * Guest order status — reachable only via the signed link
 * (/order/:ref?token=…) handed out on the confirmation page. Doubles as
 * the confirmation page itself right after checkout.
 */
export function OrderStatusView({
  orderRef,
  token,
  initial,
  confirmation = false,
  config,
  onBrowse,
}: {
  orderRef: string;
  token: string;
  initial?: GuestOrder;
  confirmation?: boolean;
  config: ShopConfig | null;
  onBrowse: () => void;
}) {
  const [order, setOrder] = useState<GuestOrder | null>(initial ?? null);
  const [notFound, setNotFound] = useState(false);

  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');

  async function pay() {
    setPaying(true);
    setError('');
    try {
      const { payment, order: next } = await shop.pay(orderRef, token);
      if (payment?.checkout_url) {
        window.location.assign(payment.checkout_url);
        return;
      }
      setOrder(next);
      if (payment?.status === 'processing') setError(t('Your payment is on its way. This page shows it once it has arrived.'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('The payment could not be started — please try again'));
      // It may have been paid meanwhile, in another tab.
      void shop.orderStatus(orderRef, token).then(setOrder).catch(() => undefined);
    }
    setPaying(false);
  }

  useEffect(() => {
    if (initial) return;
    shop
      .orderStatus(orderRef, token)
      .then(setOrder)
      .catch(() => setNotFound(true));
  }, [orderRef, token, initial]);

  if (notFound) {
    return (
      <section>
        <div className="resource__head">
          <div>
            <p className="resource__eyebrow mono">{t('ORDER STATUS')}</p>
            <h1 className="resource__title">{t('Not found.')}</h1>
            <p className="resource__desc">
              {tx('This link is not valid. Check that you copied the full URL from your confirmation — the token after {parameter} is part of it.', { parameter: <span className="mono">{verbatim('?token=')}</span> })}
            </p>
          </div>
        </div>
        <button className="btn btn--ghost" onClick={onBrowse}>{t('← BACK TO THE SHOP')}</button>
      </section>
    );
  }

  if (!order) {
    return <div className="boot mono">{t('LOADING…')}</div>;
  }

  const statusLink = `${window.location.origin}/order/${encodeURIComponent(orderRef)}?token=${encodeURIComponent(token)}`;

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">
            {confirmation ? t('ORDER PLACED') : t('ORDER STATUS')}
          </p>
          <h1 className="resource__title">
            {confirmation ? t('Thank you.') : t('Order {ref}{#shop}', { ref: order.ref })}
          </h1>
          <p className="resource__desc">
            <span className="mono">{order.ref}</span> · {t('placed {time}', { time: fmtDateTime(order.created_at) })} ·{' '}
            <StatusBadge status={order.status} /> <PaymentBadge status={order.payment_status} refunded={order.refunded_cents} />
          </p>
        </div>
      </div>

      {config?.online_payments && order.payment_status === 'unpaid' && order.status !== 'cancelled' && order.totals.gross_cents > 0 && (
        <div className="cart__actions cart__actions--start">
          <button className="btn btn--primary" onClick={() => void pay()} disabled={paying}>
            {paying ? t('ONE MOMENT…') : t('PAY {amount} ONLINE →', { amount: fmtEur(order.totals.gross_cents) })}
          </button>
        </div>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {confirmation && (
        <div className="keepbox">
          <p className="keepbox__title mono">{t('KEEP THIS LINK — IT IS YOUR ONLY KEY TO THIS ORDER')}</p>
          <p className="keepbox__link mono">{statusLink}</p>
          <p className="keepbox__hint">
            {config?.mail && <>{t('We also send it to you by email.')} </>}
            {t('There is no account. Anyone with this link can see the order status; without it, not even the order reference will get you in.')}
          </p>
        </div>
      )}

      <h2 className="section-title mono">{t('ITEMS')}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('SKU')}</th>
              <th className="mono">{t('PRODUCT')}</th>
              <th className="mono">{t('QTY')}</th>
              <th className="mono">{t('UNIT PRICE')}</th>
              <th className="mono">{t('LINE TOTAL')}</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line, i) => (
              <tr key={i}>
                <td className="table__id mono">{line.sku}</td>
                <td>{line.name}</td>
                <td className="table__num mono">{line.quantity}</td>
                <td className="table__num mono">{fmtEur(line.unit_price_cents)}</td>
                <td className="table__num mono">{fmtEur(line.line_gross_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="totals">
        {order.totals.shipping_cents > 0 && (
          <div className="totals__row mono"><span>{t('INCL. SHIPPING')}</span><span>{fmtEur(order.totals.shipping_cents)}</span></div>
        )}
        {order.totals.by_rate.map((r) => (
          <div key={r.rate} className="totals__row mono">
            <span>{t('INCL. {rate}% VAT', { rate: fmtRate(r.rate) })}</span>
            <span>{fmtEur(r.vat_cents)}</span>
          </div>
        ))}
        <div className="totals__row totals__row--gross mono">
          <span>{t('TOTAL')}</span>
          <span>{fmtEur(order.totals.gross_cents)}</span>
        </div>
        {order.refunded_cents > 0 && (
          <div className="totals__row mono"><span>{t('GIVEN BACK')}</span><span>{fmtEur(order.refunded_cents)}</span></div>
        )}
      </div>

      <h2 className="section-title mono">{t('HISTORY')}</h2>
      <div className="timeline">
        {order.events.map((event, i) => (
          <div key={i} className="timeline__row">
            <span className="timeline__at mono">{fmtDateTime(event.at)}</span>
            <StatusBadge status={event.status} />
          </div>
        ))}
      </div>

      <div className="cart__actions">
        <button className="btn btn--ghost" onClick={onBrowse}>{t('← BACK TO THE SHOP')}</button>
        {order.buyer === 'consumer' && (
          <a className="btn btn--ghost btn--legal" href={`/withdraw?order=${encodeURIComponent(order.ref)}`}>{WITHDRAW_BUTTON}</a>
        )}
      </div>
    </section>
  );
}
