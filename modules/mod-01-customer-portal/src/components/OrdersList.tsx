import { useCallback, useEffect, useRef, useState } from 'react';
import { formatMoney, ORDER_STATUSES, type OrderSummary } from '../../shared/types';
import { api, ApiError } from '../api';
import { formatDate } from '../format';
import { STATUS_LABELS, StatusBadge } from './StatusBadge';
import { t, tn } from '../i18n';

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function OrdersList({ onOpen, onAuthLost }: Props) {
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search) params.set('search', search);
      if (status) params.set('status', status);
      const data = await api.orders(params);
      if (asked !== latest.current) return;
      setOrders(data.orders);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    } finally {
      if (asked === latest.current) setLoading(false);
    }
  }, [search, status, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasFilters = search !== '' || status !== '';

  return (
    <section>
      <header className="page__head">
        <div className="page__eyebrow mono">{t('SELF-SERVICE · ORDERS')}</div>
        <h1 className="page__title">{t('Your orders')}</h1>
        <p className="page__desc">{t('Every order on your account, with live status and documents.')}</p>
      </header>

      <div className="toolbar">
        <input aria-label={t('Search order no., article, SKU')}
          className="toolbar__search field__input"
          placeholder={t('Search order no., article, SKU…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label={t('Status')}
          className="toolbar__select field__input"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('All statuses')}</option>
          {ORDER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        {hasFilters && (
          <button
            className="toolbar__clear mono"
            onClick={() => {
              setSearch('');
              setStatus('');
            }}
          >
            {t('CLEAR ×')}
          </button>
        )}
        <div className="toolbar__count mono">
          {tn(orders.length, '{n} ORDER{#shop}', '{n} ORDERS{#shop}')}
        </div>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('ORDER{#shop}')}</th>
              <th className="mono">{t('PLACED{#date}')}</th>
              <th className="mono">{t('ITEMS')}</th>
              <th className="mono">{t('TOTAL')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('DOCS')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.id} className="table__row-link" onClick={() => onOpen(order.id)}>
                <td className="mono"><button type="button" className="linklike">{order.order_no}</button></td>
                <td>{formatDate(order.placed_at)}</td>
                <td className="table__num">{order.item_count}</td>
                <td className="table__num">{formatMoney(order.total_cents, order.currency)}</td>
                <td>
                  <StatusBadge status={order.status} />
                </td>
                <td className="table__num">{order.document_count}</td>
                <td className="mono table__arrow">→</td>
              </tr>
            ))}
            {orders.length === 0 && !loading && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {hasFilters ? t('NO ORDERS MATCH THE CURRENT FILTERS') : t('NO ORDERS{#shop}')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
