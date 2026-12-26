import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FieldError, Product, Supplier } from '../../shared/types';
import { api, ApiError, type PoListRow } from '../api';
import { fmtDate, fmtQty } from '../format';
import { parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { StatusBadge } from './StatusBadge';
import { Can } from '../access';
import { Pager, usePagedList, type PageRequest } from '../paging';
import { Modal } from './Modal';
import { t } from '../i18n';

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

interface DraftLine {
  product_id: string;
  quantity: string;
}

export function PurchaseOrdersView({ onOpen, onAuthLost }: Props) {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [creating, setCreating] = useState(false);
  const [supplier, setSupplier] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([{ product_id: '', quantity: '' }]);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);

  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load purchase orders'));
    },
    [onAuthLost],
  );
  const fetchPage = useCallback(async (page: PageRequest, signal: AbortSignal) => {
    const data = await api.purchaseOrders(page, signal);
    return { items: data.purchase_orders, total: data.total };
  }, []);
  const { items: rows, total, offset, setOffset } = usePagedList<PoListRow>(fetchPage, '', onError);

  // The pickers of the new-PO form: suppliers and the product catalogue.
  const load = useCallback(async () => {
    try {
      const [{ suppliers: sups }, { products: prods }] = await Promise.all([api.suppliers(), api.products()]);
      setSuppliers(sups);
      setProducts(prods);
      setSupplier((s) => s || String(sups[0]?.id ?? ''));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load purchase orders'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFormError('');
    setFieldErrors([]);
    try {
      const created = await api.createPurchaseOrder({
        supplier_id: Number(supplier),
        lines: lines
          .filter((l) => l.product_id !== '' && l.quantity !== '')
          .map((l) => ({ product_id: Number(l.product_id), quantity: parseDecimal(l.quantity) ?? NaN })),
      });
      setCreating(false);
      setLines([{ product_id: '', quantity: '' }]);
      onOpen(created.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      if (err instanceof ApiError) {
        setFormError(err.message);
        setFieldErrors(err.details);
      } else {
        setFormError(t('Request failed'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.03 · PURCHASING')}</div>
          <h1 className="resource__title">{t('Purchase orders')}</h1>
          <p className="resource__desc">{t('draft → ordered → partially received → received, or closed when the rest will not come.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              {t('+ NEW PO')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('PO NO.')}</th>
              <th className="mono">{t('SUPPLIER')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('LINES')}</th>
              <th className="mono">{t('ORDERED')}</th>
              <th className="mono">{t('RECEIVED')}</th>
              <th className="mono">{t('CREATED')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((po) => (
              <tr key={po.id} onClick={() => onOpen(po.id)}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(po.id)}>
                    {po.po_number}
                  </button>
                </td>
                <td>{po.supplier_name}</td>
                <td>
                  <StatusBadge status={po.status} />
                </td>
                <td className="table__num mono">{po.line_count}</td>
                <td className="table__num mono">{fmtQty(po.qty_ordered)}</td>
                <td className="table__num mono">{fmtQty(po.qty_received)}</td>
                <td className="mono table__id">{fmtDate(po.created_at)}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO PURCHASE ORDERS YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={total} onChange={setOffset} />

      {creating && (
        <Modal onClose={() => setCreating(false)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <div className="modal__eyebrow mono">{t('NEW PURCHASE ORDER')}</div>
            <h2 className="modal__title">{t('Draft PO')}</h2>
            {formError && <div className="modal__error mono" role="alert">{formError}</div>}
            {fieldErrors.length > 0 && (
              <div className="modal__error mono" role="alert">
                {fieldErrors.map((e) => `${e.field}: ${e.message}`).join(' · ')}
              </div>
            )}
            <div className="modal__fields">
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">
                  {t('SUPPLIER')} <span className="field__req">*</span>
                </span>
                <select className="field__input" value={supplier} onChange={(e) => setSupplier(e.target.value)}>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              {lines.map((line, i) => (
                <div key={i} className="po-line" style={{ gridColumn: '1 / -1' }}>
                  <label className="field po-line__product">
                    <span className="field__label mono">{t('LINE {value} · PRODUCT', { value: i + 1 })}</span>
                    <select
                      className="field__input"
                      value={line.product_id}
                      onChange={(e) => {
                        const next = [...lines];
                        next[i] = { ...line, product_id: e.target.value };
                        setLines(next);
                      }}
                    >
                      <option value="">{t('— select —')}</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.sku} — {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field po-line__qty">
                    <span className="field__label mono">{t('QTY')}</span>
                    <DecimalInput
                      value={line.quantity}
                      onText={(quantity) => {
                        const next = [...lines];
                        next[i] = { ...line, quantity };
                        setLines(next);
                      }}
                    />
                  </label>
                  <button
                    className="rowbtn rowbtn--danger mono po-line__remove"
                    type="button"
                    disabled={lines.length === 1}
                    onClick={() => setLines(lines.filter((_, j) => j !== i))}
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                className="toolbar__clear mono"
                type="button"
                style={{ justifySelf: 'start' }}
                onClick={() => setLines([...lines, { product_id: '', quantity: '' }])}
              >
                {t('+ ADD LINE')}
              </button>
            </div>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setCreating(false)}>
                {t('CANCEL')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy}>
                {busy ? t('SAVING…') : t('CREATE DRAFT →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
