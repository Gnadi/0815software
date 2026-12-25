import { useCallback, useEffect, useState } from 'react';
import type { PoRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, fmtEur } from '../format';
import { PoBadge, TierProgress } from './StatusBadge';
import { Can } from '../access';
import { Pager } from './Pager';
import { t, tn } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  /** From the address: only orders in this state. */
  initialStatus?: string;
  onOpen: (id: number) => void;
  onNew: () => void;
  onAuthLost: () => void;
}

const FILTERS = [
  { value: '', label: t('ALL') },
  { value: 'draft', label: t('DRAFT') },
  { value: 'submitted', label: t('SUBMITTED') },
  { value: 'approved', label: t('APPROVED') },
  { value: 'ordered', label: t('ORDERED') },
  { value: 'closed', label: t('CLOSED') },
];

export function PosView({ initialStatus = '', onOpen, onNew, onAuthLost }: Props) {
  const [rows, setRows] = useState<PoRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState(initialStatus);
  const [error, setError] = useState('');

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (search.trim()) params.set('search', search.trim());
      if (filter) params.set('status', filter);
      const page = await api.pos(params, signal);
      if (signal.aborted) return;
      setRows(page.pos);
      setTotal(page.total);
      setError('');
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load purchase orders'));
    }
  }, [search, filter, onAuthLost, offset]);

  // A new search or filter starts again at the first page.
  useEffect(() => setOffset(0), [search, filter]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so a fast typist neither
    // fires a query per keystroke nor sees an older answer land last.
    const controller = new AbortController();
    const timer = setTimeout(() => void load(controller.signal), 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ PRC.02 · ORDERING')}</div>
          <h1 className="resource__title">{t('Purchase Orders')}</h1>
          <p className="resource__desc">
            {t('draft → submitted → approved (tier by tier) → ordered → closed; rejection returns to draft.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={onNew}>
              {t('+ NEW PO')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search number or supplier')}
          className="field__input toolbar__search"
          placeholder={t('Search number or supplier…')}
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
        <span className="toolbar__count mono">{rows ? tn(total, '{n} PO', '{n} POS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NUMBER')}</th>
              <th className="mono">{t('SUPPLIER')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('APPROVALS')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('TOTAL')}</th>
              <th className="mono">{t('CREATED')}</th>
              <th className="mono">{t('ORDERED')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((po) => (
              <tr key={po.id}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(po.id)}>
                    {po.number}
                  </button>
                </td>
                <td className="table__text">{po.supplier_name}</td>
                <td>
                  <PoBadge status={po.status} />
                </td>
                <td>
                  <TierProgress required={po.required_tiers} approved={po.approved_tiers} />
                </td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>
                  {fmtEur(po.total_cents)}
                </td>
                <td className="mono table__id">{fmtDate(po.created_at)}</td>
                <td className="mono table__id">{po.ordered_at ? fmtDate(po.ordered_at) : '—'}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO PURCHASE ORDERS MATCH')}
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
