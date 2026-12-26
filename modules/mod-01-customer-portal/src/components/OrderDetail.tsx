import { useEffect, useState } from 'react';
import { formatMoney, type OrderDetailResponse } from '../../shared/types';
import { api, ApiError, documentDownloadUrl } from '../api';
import { docType, formatDateTime } from '../format';
import { STATUS_LABELS, StatusBadge } from './StatusBadge';
import { t } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onAuthLost: () => void;
}

export function OrderDetail({ id, onBack, onAuthLost }: Props) {
  const [data, setData] = useState<OrderDetailResponse | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .order(id)
      .then(setData)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        // Another customer's order answers the same as none at all.
        else if (err instanceof ApiError && err.status === 404) setError(t('There is no such order on your account.'));
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      });
  }, [id, onAuthLost]);

  if (error) {
    return (
      <section>
        <button className="backlink mono" onClick={onBack}>
          {t('← ALL ORDERS{#shop}')}
        </button>
        <div className="page__error mono" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return <div className="boot mono">{t('LOADING…')}</div>;
  }

  const { order, items, events, documents } = data;

  return (
    <section>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL ORDERS{#shop}')}
      </button>
      <header className="page__head page__head--split">
        <div>
          <div className="page__eyebrow mono">{t('ORDER · {order_no}{#shop}', { order_no: order.order_no })}</div>
          <h1 className="page__title">{formatMoney(order.total_cents, order.currency)}</h1>
        </div>
        <StatusBadge status={order.status} />
      </header>

      <div className="detail">
        <div className="detail__col">
          <h2 className="detail__heading mono">{t('LINE ITEMS')}</h2>
          <div className="table-wrap">
            <table className="table table--tight">
              <thead>
                <tr>
                  <th className="mono">{t('SKU')}</th>
                  <th className="mono">{t('DESCRIPTION')}</th>
                  <th className="mono">{t('QTY')}</th>
                  <th className="mono">{t('UNIT{#price}')}</th>
                  <th className="mono">{t('AMOUNT')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="mono">{item.sku}</td>
                    <td>{item.description}</td>
                    <td className="table__num">{item.quantity}</td>
                    <td className="table__num">{formatMoney(item.unit_price_cents, order.currency)}</td>
                    <td className="table__num">
                      {formatMoney(item.quantity * item.unit_price_cents, order.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h2 className="detail__heading mono">{t('DOCUMENTS')}</h2>
          {documents.length === 0 ? (
            <p className="detail__none mono">{t('NO DOCUMENTS YET')}</p>
          ) : (
            <ul className="doclist">
              {documents.map((doc) => (
                <li key={doc.id} className="doclist__row">
                  <span className="doclist__type mono">{docType(doc.doc_type)}</span>
                  <span className="doclist__title">{doc.title}</span>
                  <a className="rowbtn mono" href={documentDownloadUrl(doc.id)} download>
                    {t('DOWNLOAD ↓')}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="detail__col">
          <h2 className="detail__heading mono">{t('STATUS TIMELINE')}</h2>
          <ol className="timeline">
            {events.map((event, index) => (
              <li
                key={event.id}
                className={`timeline__step ${index === events.length - 1 ? 'is-current' : ''}`}
              >
                <span className="timeline__dot" />
                <div>
                  <div className="timeline__status mono">{STATUS_LABELS[event.status]}</div>
                  <div className="timeline__at mono">{formatDateTime(event.at)}</div>
                  {event.note && <div className="timeline__note">{event.note}</div>}
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
