import { useCallback, useState } from 'react';
import type { StockRow, Warehouse } from '../../shared/types';
import { api, ApiError, pageQuery, stockExportUrl } from '../api';
import { fmtQty } from '../format';
import { MovementModal, type MovementMode } from './MovementModal';
import { Can } from '../access';
import { ScanBox } from './ScanBox';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { t, tn } from '../i18n';

interface Props {
  warehouses: Warehouse[];
  onOpenProduct: (id: number) => void;
  onAuthLost: () => void;
}

export function StockOverview({ warehouses, onOpenProduct, onAuthLost }: Props) {
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [lowOnly, setLowOnly] = useState(false);
  const [modal, setModal] = useState<MovementMode | null>(null);
  const [error, setError] = useState('');

  const params = useCallback(() => {
    const p = new URLSearchParams();
    if (query) p.set('search', query);
    if (lowOnly) p.set('low', '1');
    return p;
  }, [query, lowOnly]);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.stock(pageQuery(page, params()), signal);
      setError('');
      return { items: data.rows, total: data.total };
    },
    [params],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load stock'));
    },
    [onAuthLost],
  );
  const { items: rows, total, offset, setOffset, reload: load } = usePagedList<StockRow>(fetchPage, params().toString(), onError);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.01 · STOCK')}</div>
          <h1 className="resource__title">{t('Stock overview')}</h1>
          <p className="resource__desc">
            {t('Current levels per warehouse, derived from the movement ledger.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--ghost" onClick={() => setModal('adjustment')}>
              {t('ADJUST')}
            </button>
          </Can>
          <Can>
            <button className="btn btn--ghost" onClick={() => setModal('transfer')}>
              {t('TRANSFER')}
            </button>
          </Can>
          <Can>
            <button className="btn btn--primary" onClick={() => setModal('receipt')}>
              {t('+ RECEIPT')}
            </button>
          </Can>
        </div>
      </div>

      <ScanBox label={t('SCAN TO OPEN')} onFound={(product) => onOpenProduct(product.id)} onAuthLost={onAuthLost} />

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search SKU or name')}
          className="field__input toolbar__search"
          placeholder={t('Search SKU or name…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label className="toolbar__toggle mono">
          <input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />
          {t('LOW STOCK ONLY')}
        </label>
        <a className="toolbar__clear mono" href={stockExportUrl(params())} download>
          {t('EXPORT CSV ↓')}
        </a>
        <span className="toolbar__count mono">{rows ? tn(total, '{n} PRODUCT', '{n} PRODUCTS') : '…'}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('SKU')}</th>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('UNIT')}</th>
              {warehouses.map((w) => (
                <th key={w.id} className="mono" title={w.name}>
                  {w.code}
                </th>
              ))}
              <th className="mono">{t('TOTAL')}</th>
              <th className="mono" title={t('Still reserved for orders (MOD-17), derived from what they need minus what was delivered')}>{t('RESERVED')}</th>
              <th className="mono" title={t('Total minus reserved; below zero when orders want more than is there')}>{t('AVAILABLE')}</th>
              <th className="mono">{t('REORDER PT')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((row) => (
              <tr
                key={row.id}
                className={row.low ? 'is-low' : ''}
                onClick={() => onOpenProduct(row.id)}
              >
                <td className="mono"><button type="button" className="linklike">{row.sku}</button></td>
                <td>
                  {row.name}
                  {row.low && <span className="lowflag mono">{t('LOW')}</span>}
                </td>
                <td className="mono table__id">{row.unit}</td>
                {warehouses.map((w) => (
                  <td key={w.id} className="table__num mono">
                    {fmtQty(row.levels[w.id] ?? 0)}
                  </td>
                ))}
                <td className="table__num mono">
                  <strong>{fmtQty(row.total)}</strong>
                </td>
                <td className="table__num mono table__id">{row.reserved > 0 ? fmtQty(row.reserved) : '—'}</td>
                <td className={`table__num mono ${row.available < 0 ? 'qty-neg' : ''}`}>{fmtQty(row.available)}</td>
                <td className="table__num mono table__id">{fmtQty(row.reorder_point)}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7 + warehouses.length}>
                  {t('NO PRODUCTS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={total} onChange={setOffset} />

      {modal && (
        <MovementModal
          mode={modal}
          warehouses={warehouses}
          onClose={() => setModal(null)}
          onDone={() => {
            setModal(null);
            void load();
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}
