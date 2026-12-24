import { useCallback, useEffect, useState } from 'react';
import type { MovementRow, Product } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDateTime, fmtQty } from '../format';
import { Pager, usePagedList, type PageRequest } from '../paging';
import { BarcodeLabel } from './BarcodeLabel';
import { t, tn, tx } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onAuthLost: () => void;
}

interface StockEntry {
  warehouse_id: number;
  code: string;
  name: string;
  level: number;
}

const TYPE_LABELS: Record<MovementRow['type'], string> = {
  receipt: t('RECEIPT'),
  transfer_out: t('TRANSFER OUT'),
  transfer_in: t('TRANSFER IN'),
  adjustment: t('ADJUSTMENT'),
  po_receipt: t('PO RECEIPT'),
  goods_issue: t('GOODS ISSUE'),
};

export function ProductDetail({ id, onBack, onAuthLost }: Props) {
  const [product, setProduct] = useState<Product | null>(null);
  const [stock, setStock] = useState<StockEntry[]>([]);
  const [error, setError] = useState('');

  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load product'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const detail = await api.productDetail(id);
      setProduct(detail.product);
      setStock(detail.stock);
      setError('');
    } catch (err) {
      onError(err);
    }
  }, [id, onError]);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.productMovements(id, page, signal);
      return { items: data.movements, total: data.total };
    },
    [id],
  );
  const { items: movements, total: movementTotal, offset, setOffset } = usePagedList<MovementRow>(fetchPage, String(id), onError);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <div>
        <button className="backlink mono" onClick={onBack}>
          {t('← PRODUCTS')}
        </button>
        <div className="resource__error mono" role="alert">{error}</div>
      </div>
    );
  }
  if (!product || !movements) {
    return <div className="boot mono">{t('LOADING…')}</div>;
  }

  const total = stock.reduce((a, s) => a + s.level, 0);
  const low = total <= product.reorder_point;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← PRODUCTS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.02 · PRODUCT')}</div>
          <h1 className="resource__title">
            <span className="mono">{product.sku}</span> — {product.name}
          </h1>
          <p className="resource__desc">
            {t('Unit {unit} · reorder point {reorder_point}', { unit: product.unit, reorder_point: fmtQty(product.reorder_point) })}
            {product.barcode && <> · {tx('barcode {barcode}', { barcode: <span className="mono">{product.barcode}</span> })}</>}
            {low && <span className="lowflag mono">{t('LOW')}</span>}
          </p>
        </div>
        <div className="resource__actions">
          <button className="btn btn--ghost" onClick={() => window.print()}>
            {t('PRINT LABEL')}
          </button>
        </div>
      </div>

      <BarcodeLabel product={product} />

      <div className="stat-row">
        {stock.map((s) => (
          <div key={s.warehouse_id} className="stat">
            <div className="stat__label mono" title={s.name}>
              {s.code}
            </div>
            <div className="stat__value mono">{fmtQty(s.level)}</div>
          </div>
        ))}
        <div className="stat stat--total">
          <div className="stat__label mono">{t('TOTAL')}</div>
          <div className="stat__value mono">{fmtQty(total)}</div>
        </div>
      </div>

      <h2 className="section-title mono">{tn(movementTotal, 'MOVEMENT HISTORY · {n} ENTRY', 'MOVEMENT HISTORY · {n} ENTRIES')}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('DATE')}</th>
              <th className="mono">{t('TYPE')}</th>
              <th className="mono">{t('WAREHOUSE')}</th>
              <th className="mono">{t('QTY')}</th>
              <th className="mono">{t('REFERENCE')}</th>
              <th className="mono">{t('NOTE')}</th>
              <th className="mono">{t('BY')}</th>
            </tr>
          </thead>
          <tbody>
            {movements.map((m) => (
              <tr key={m.id}>
                <td className="mono table__id">{fmtDateTime(m.created_at)}</td>
                <td>
                  <span className={`movetype mono movetype--${m.type}`}>{TYPE_LABELS[m.type]}</span>
                </td>
                <td className="mono">{m.warehouse_code}</td>
                <td className={`table__num mono ${m.quantity < 0 ? 'qty-neg' : 'qty-pos'}`}>
                  {fmtQty(m.quantity, true)}
                </td>
                <td className="mono table__id">{m.reference ?? '—'}</td>
                <td className="note-cell">{m.note ?? ''}</td>
                <td className="mono table__id">{m.actor ?? '—'}</td>
              </tr>
            ))}
            {movements.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO MOVEMENTS YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={movementTotal} onChange={setOffset} />
    </div>
  );
}
