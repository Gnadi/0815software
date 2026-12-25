import { useCallback, useEffect, useState } from 'react';
import type { RfqRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate } from '../format';
import { RfqBadge } from './StatusBadge';
import { Can } from '../access';
import { Pager } from './Pager';
import { t, tn } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  onOpen: (id: number) => void;
  onNew: () => void;
  onAuthLost: () => void;
}

const FILTERS = [
  { value: '', label: t('ALL') },
  { value: 'open', label: t('OPEN') },
  { value: 'quoted', label: t('QUOTED') },
  { value: 'awarded', label: t('AWARDED') },
  { value: 'closed', label: t('CLOSED') },
];

export function RfqsView({ onOpen, onNew, onAuthLost }: Props) {
  const [rows, setRows] = useState<RfqRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (search.trim()) params.set('search', search.trim());
      if (filter) params.set('status', filter);
      const page = await api.rfqs(params, signal);
      if (signal.aborted) return;
      setRows(page.rfqs);
      setTotal(page.total);
      setError('');
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load RFQs'));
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
          <div className="resource__eyebrow mono">{t('§ PRC.01 · SOURCING')}</div>
          <h1 className="resource__title">{t('Requests for Quotation')}</h1>
          <p className="resource__desc">{t('open → quoted → awarded (draft PO) or closed without award.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={onNew}>
              {t('+ NEW RFQ')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search title')}
          className="field__input toolbar__search"
          placeholder={t('Search title…')}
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
        <span className="toolbar__count mono">{rows ? tn(total, '{n} RFQ', '{n} RFQS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">#</th>
              <th className="mono">{t('TITLE')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('LINES')}</th>
              <th className="mono">{t('INVITED')}</th>
              <th className="mono">{t('QUOTES')}</th>
              <th className="mono">{t('DUE')}</th>
              <th className="mono">{t('AWARDED TO')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((rfq) => (
              <tr key={rfq.id}>
                <td className="mono table__id">{t('RFQ-{id}', { id: rfq.id })}</td>
                <td className="table__text">
                  <button className="linklike" onClick={() => onOpen(rfq.id)}>
                    {rfq.title}
                  </button>
                </td>
                <td>
                  <RfqBadge status={rfq.status} />
                </td>
                <td className="table__num mono">{rfq.line_count}</td>
                <td className="table__num mono">{rfq.invited_count}</td>
                <td className="table__num mono">{rfq.quote_count}</td>
                <td className="mono table__id">{rfq.due_date ? fmtDate(rfq.due_date) : '—'}</td>
                <td className="table__id table__text">{rfq.awarded_supplier_name ?? '—'}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={8}>
                  {t('NO RFQS MATCH')}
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
