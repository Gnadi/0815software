import { useCallback, useState, type FormEvent } from 'react';
import { UNITS, type FieldError, type StockRow } from '../../shared/types';
import { api, ApiError, pageQuery } from '../api';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { fmtQty } from '../format';
import { decimalText, parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { Can } from '../access';
import { Modal } from './Modal';
import { t, tn } from '../i18n';

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

interface FormState {
  id?: number;
  sku: string;
  name: string;
  unit: string;
  reorder_point: string;
  barcode: string;
}

const EMPTY: FormState = { sku: '', name: '', unit: 'pcs', reorder_point: '0', barcode: '' };

export function ProductsView({ onOpen, onAuthLost }: Props) {
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const p = new URLSearchParams();
      if (query) p.set('search', query);
      const data = await api.stock(pageQuery(page, p), signal);
      setError('');
      return { items: data.rows, total: data.total };
    },
    [query],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load products'));
    },
    [onAuthLost],
  );
  const { items: rows, total, offset, setOffset, reload: load } = usePagedList<StockRow>(fetchPage, query, onError);

  function fieldError(field: string): string | undefined {
    return fieldErrors.find((e) => e.field === field)?.message;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setFormError('');
    setFieldErrors([]);
    const values = {
      sku: form.sku,
      name: form.name,
      unit: form.unit,
      reorder_point: form.reorder_point === '' ? 0 : (parseDecimal(form.reorder_point) ?? NaN),
      barcode: form.barcode.trim() || null,
    };
    try {
      if (form.id === undefined) await api.createProduct(values);
      else await api.updateProduct(form.id, values);
      setForm(null);
      void load();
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

  async function remove(row: StockRow) {
    if (!window.confirm(t('Delete product {sku}? Only possible without ledger history.', { sku: row.sku }))) return;
    try {
      await api.deleteProduct(row.id);
      void load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Delete failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.02 · PRODUCTS')}</div>
          <h1 className="resource__title">{t('Products')}</h1>
          <p className="resource__desc">{t('SKUs, units and reorder points. Levels come from the ledger.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setForm(EMPTY)}>
              {t('+ ADD PRODUCT')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search SKU or name')}
          className="field__input toolbar__search"
          placeholder={t('Search SKU or name…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{rows ? tn(total, '{n} PRODUCT', '{n} PRODUCTS') : '…'}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('SKU')}</th>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('UNIT')}</th>
              <th className="mono">{t('REORDER PT')}</th>
              <th className="mono">{t('TOTAL STOCK')}</th>
              <th className="mono"></th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((row) => (
              <tr key={row.id} className={row.low ? 'is-low' : ''}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(row.id)}>
                    {row.sku}
                  </button>
                </td>
                <td>
                  {row.name}
                  {row.low && <span className="lowflag mono">{t('LOW')}</span>}
                </td>
                <td className="mono table__id">{row.unit}</td>
                <td className="table__num mono">{fmtQty(row.reorder_point)}</td>
                <td className="table__num mono">{fmtQty(row.total)}</td>
                <td>
                  <div className="table__rowactions">
                    <button className="rowbtn mono" onClick={() => onOpen(row.id)}>
                      {t('HISTORY')}
                    </button>
                    <Can>
                      <button
                        className="rowbtn mono"
                        onClick={() =>
                          setForm({
                            id: row.id,
                            sku: row.sku,
                            name: row.name,
                            unit: row.unit,
                            reorder_point: decimalText(row.reorder_point),
                            barcode: row.barcode ?? '',
                          })
                        }
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    <Can>
                      <button className="rowbtn rowbtn--danger mono" onClick={() => void remove(row)}>
                        {t('DELETE')}
                      </button>
                    </Can>
                  </div>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO PRODUCTS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={total} onChange={setOffset} />

      {form && (
        <Modal onClose={() => setForm(null)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <div className="modal__eyebrow mono">{form.id === undefined ? t('NEW PRODUCT') : t('EDIT PRODUCT')}</div>
            <h2 className="modal__title">{form.id === undefined ? t('Add product') : form.sku}</h2>
            {formError && <div className="modal__error mono" role="alert">{formError}</div>}
            <div className="modal__fields">
              <label className="field">
                <span className="field__label mono">
                  {t('SKU')} <span className="field__req">*</span>
                </span>
                <input
                  className="field__input mono"
                  value={form.sku}
                  onChange={(e) => setForm({ ...form, sku: e.target.value.toUpperCase() })}
                  placeholder={t('HW-1004')}
                  autoFocus
                />
                {fieldError('sku') && <span className="field__error mono" role="alert">{fieldError('sku')}</span>}
              </label>
              <label className="field">
                <span className="field__label mono">{t('UNIT')}</span>
                <select
                  className="field__input"
                  value={form.unit}
                  onChange={(e) => setForm({ ...form, unit: e.target.value })}
                >
                  {UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">
                  {t('NAME')} <span className="field__req">*</span>
                </span>
                <input
                  className="field__input"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
                {fieldError('name') && <span className="field__error mono" role="alert">{fieldError('name')}</span>}
              </label>
              <label className="field">
                <span className="field__label mono">{t('REORDER POINT')}</span>
                <DecimalInput value={form.reorder_point} onText={(reorder_point) => setForm({ ...form, reorder_point })} />
                {fieldError('reorder_point') && (
                  <span className="field__error mono" role="alert">{fieldError('reorder_point')}</span>
                )}
              </label>
              <label className="field">
                <span className="field__label mono">{t('BARCODE (EAN / UPC)')}</span>
                <input
                  className="field__input mono"
                  inputMode="numeric"
                  placeholder={t('optional — scan or type')}
                  value={form.barcode}
                  onChange={(e) => setForm({ ...form, barcode: e.target.value })}
                />
                {fieldError('barcode') && <span className="field__error mono" role="alert">{fieldError('barcode')}</span>}
              </label>
            </div>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setForm(null)}>
                {t('CANCEL')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy}>
                {busy ? t('SAVING…') : t('SAVE →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
