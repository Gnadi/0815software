import { useEffect, useMemo, useState } from 'react';
import type { OfferRow } from '../../shared/types';
import { api, ApiError, offersCsvUrl } from '../api';
import { fmtDate, fmtEur } from '../format';
import { StatusBadge } from './StatusBadge';
import { Can } from '../access';
import { Pager } from './Pager';
import { t, tn } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  /** Status filter to open with, from a deep link (`/offers?status=sent`). */
  initialStatus?: string;
  onOpen: (id: number) => void;
  onNew: () => void;
  onAuthLost: () => void;
}

const FILTERS = [
  { value: '', label: t('ALL') },
  { value: 'draft', label: t('DRAFT') },
  { value: 'sent', label: t('SENT') },
  { value: 'expired', label: t('EXPIRED') },
  { value: 'accepted', label: t('ACCEPTED') },
  { value: 'rejected', label: t('REJECTED') },
  { value: 'withdrawn', label: t('WITHDRAWN') },
  { value: 'superseded', label: t('SUPERSEDED') },
];

export function OffersView({ initialStatus, onOpen, onNew, onAuthLost }: Props) {
  const [rows, setRows] = useState<OfferRow[] | null>(null);
  const [search, setSearch] = useState('');
  // A status this view does not offer is dropped rather than sent to the API:
  // an unknown filter would return nothing and read as "no offers" instead of
  // as the bad link it is.
  const [filter, setFilter] = useState(() =>
    FILTERS.some((f) => f.value !== '' && f.value === initialStatus) ? (initialStatus as string) : '',
  );
  const [error, setError] = useState('');

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (search.trim()) p.set('search', search.trim());
    if (filter) p.set('status', filter);
    return p;
  }, [search, filter]);

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  // A new search or filter starts again at the first page.
  useEffect(() => setOffset(0), [params]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so a fast typist neither
    // fires a query per keystroke nor sees an older answer land last.
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const paged = new URLSearchParams(params);
        paged.set('limit', String(PAGE_SIZE));
        paged.set('offset', String(offset));
        const page = await api.offers(paged, controller.signal);
        setRows(page.offers);
        setTotal(page.total);
        setError('');
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load offers'));
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [params, offset, onAuthLost]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ OFF.01 · SALES')}</div>
          <h1 className="resource__title">{t('Offers')}</h1>
          <p className="resource__desc">{t('draft → sent → accepted / rejected; expired is derived from the validity date.')}</p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={offersCsvUrl(params)}>
            {t('CSV ↓')}
          </a>
          <Can>
            <button className="btn btn--primary" onClick={onNew}>
              {t('+ NEW OFFER')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search number, title or customer')}
          className="field__input toolbar__search"
          placeholder={t('Search number, title or customer…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label={t('Show')} className="field__input toolbar__filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
          {FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{rows ? tn(total, '{n} OFFER', '{n} OFFERS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NUMBER')}</th>
              <th className="mono">{t('TITLE')}</th>
              <th className="mono">{t('CUSTOMER')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('VALID UNTIL')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('NET')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('GROSS')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((o) => (
              <tr
                key={o.id}
                className={o.expired ? 'is-expired' : o.status === 'superseded' ? 'is-superseded' : ''}
                onClick={() => onOpen(o.id)}
                style={{ cursor: 'pointer' }}
              >
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(o.id)}>
                    {o.number ?? t('DRAFT #{id}', { id: o.id })}
                  </button>
                </td>
                <td>{o.title}</td>
                <td>{o.customer_name}</td>
                <td>
                  <StatusBadge status={o.status} />
                </td>
                <td className="mono table__id">{o.valid_until ? fmtDate(o.valid_until) : '—'}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(o.net_cents)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(o.gross_cents)}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO OFFERS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />
    </div>
  );
}
