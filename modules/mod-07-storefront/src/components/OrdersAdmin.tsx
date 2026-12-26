import { useCallback, useMemo, useState } from 'react';
import { ORDER_STATUSES, PAYMENT_STATUSES, type OrderRow } from '../../shared/types';
import { admin, ApiError, ordersCsvUrl } from '../api';
import { fmtDateTime, fmtEur } from '../format';
import { ORDER_LABELS, PAYMENT_LABELS, StatusBadge, PaymentBadge } from './StatusBadge';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { t, tn } from '../i18n';

export function OrdersAdmin({
  onOpen,
  onAuthLost,
}: {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}) {
  const [status, setStatus] = useState('');
  const [payment, setPayment] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const query = useDebounced(search.trim());

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (status) p.set('status', status);
    if (payment) p.set('payment', payment);
    if (query) p.set('search', query);
    return p;
  }, [status, payment, query]);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const res = await admin.orders(params, page, signal);
      setError('');
      return { items: res.orders, total: res.total };
    },
    [params],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(t('Could not load orders'));
    },
    [onAuthLost],
  );
  const page = usePagedList<OrderRow>(fetchPage, params.toString(), onError);
  const orders = page.items ?? [];

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('ORDERS{#shop}')}</p>
          <h1 className="resource__title">{t('Orders{#shop}')}</h1>
          <p className="resource__desc">{t('Totals are derived from the snapshot lines — nothing stored, nothing stale.')}</p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={ordersCsvUrl(params)}>
            {t('EXPORT CSV ↓')}
          </a>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search ref / company / customer / email')}
          className="field__input toolbar__search"
          placeholder={t('Search ref / company / customer / email…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label={t('Status')}
          className="field__input toolbar__filter"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('STATUS: ALL')}</option>
          {ORDER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {ORDER_LABELS[s]}
            </option>
          ))}
        </select>
        <select aria-label={t('Payment')}
          className="field__input toolbar__filter"
          value={payment}
          onChange={(e) => setPayment(e.target.value)}
        >
          <option value="">{t('PAYMENT: ALL')}</option>
          {PAYMENT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {PAYMENT_LABELS[s]}
            </option>
          ))}
        </select>
        {(status || payment || search) && (
          <button
            className="toolbar__clear mono"
            onClick={() => {
              setStatus('');
              setPayment('');
              setSearch('');
            }}
          >
            {t('CLEAR')}
          </button>
        )}
        <span className="toolbar__count mono">{tn(page.total, '{n} ORDER{#shop}', '{n} ORDERS{#shop}')}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('REF')}</th>
              <th className="mono">{t('PLACED')}</th>
              <th className="mono">{t('CUSTOMER')}</th>
              <th className="mono">{t('ITEMS')}</th>
              <th className="mono">{t('TOTAL')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('PAYMENT')}</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id} onClick={() => onOpen(order.id)} style={{ cursor: 'pointer' }}>
                <td className="mono"><button type="button" className="linklike">{order.ref}</button></td>
                <td className="table__id mono">{fmtDateTime(order.created_at)}</td>
                <td>{order.company ?? order.customer_name}</td>
                <td className="table__num mono">{order.item_count}</td>
                <td className="table__num mono">{fmtEur(order.gross_cents)}</td>
                <td><StatusBadge status={order.status} /></td>
                <td><PaymentBadge status={order.payment_status} refunded={order.refunded_cents} /></td>
              </tr>
            ))}
            {orders.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO ORDERS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </section>
  );
}
