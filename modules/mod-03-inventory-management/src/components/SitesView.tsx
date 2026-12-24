import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FieldError, Supplier, Warehouse } from '../../shared/types';
import { api, ApiError } from '../api';
import { Can } from '../access';
import { EraseContact } from './EraseContact';
import { Modal } from './Modal';
import { t } from '../i18n';

/** Warehouses and suppliers — what an empty installation is set up with first. */

type Kind = 'warehouse' | 'supplier';
interface FormState {
  kind: Kind;
  id: number | null;
  /** The warehouse's code; the supplier's email. */
  second: string;
  name: string;
}

export function SitesView({ warehouses, onWarehousesChanged, onAuthLost }: { warehouses: Warehouse[]; onWarehousesChanged: () => void; onAuthLost: () => void }) {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);
  const [erasing, setErasing] = useState<Supplier | null>(null);

  const load = useCallback(async () => {
    try {
      setSuppliers((await api.suppliers()).suppliers);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load suppliers'));
    }
  }, [onAuthLost]);
  useEffect(() => void load(), [load]);

  const open = (next: FormState | null) => {
    setForm(next);
    setError('');
    setFieldErrors([]);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setError('');
    setFieldErrors([]);
    try {
      if (form.kind === 'warehouse') {
        await api.saveWarehouse(form.id, { code: form.second, name: form.name });
        onWarehousesChanged();
      } else {
        await api.saveSupplier(form.id, { name: form.name, email: form.second });
        await load();
      }
      open(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Save failed'));
      if (err instanceof ApiError) setFieldErrors(err.details);
    } finally {
      setBusy(false);
    }
  }

  const secondField = form?.kind === 'warehouse' ? 'code' : 'email';
  const message = (field: string) => fieldErrors.find((e) => e.field === field)?.message;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.04 · SETUP')}</div>
          <h1 className="resource__title">{t('Warehouses & suppliers')}</h1>
          <p className="resource__desc">{t('Where stock lies and who delivers it. Neither is deleted: the ledger and the purchase orders refer to them.')}</p>
        </div>
      </div>
      {error && !form && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="section-title mono">{t('WAREHOUSES')}</div>
      <Table
        head={[t('CODE'), t('NAME')]}
        level="manage"
        empty={t('NO WAREHOUSE YET — ADD ONE TO RECEIVE STOCK')}
        rows={warehouses.map((w) => ({ id: w.id, cells: [w.code, w.name], edit: () => open({ kind: 'warehouse', id: w.id, second: w.code, name: w.name }) }))}
      />
      <Can level="manage">
        <button className="btn btn--primary" onClick={() => open({ kind: 'warehouse', id: null, second: '', name: '' })}>
          {t('+ ADD WAREHOUSE')}
        </button>
      </Can>

      <div className="section-title mono">{t('SUPPLIERS')}</div>
      <Table
        head={[t('NAME'), t('EMAIL')]}
        level="edit"
        empty={t('NO SUPPLIERS YET')}
        rows={suppliers.map((s) => ({ id: s.id, cells: [s.name, s.email ?? '—'], edit: () => open({ kind: 'supplier', id: s.id, second: s.email ?? '', name: s.name }), erase: () => setErasing(s) }))}
      />
      <Can>
        <button className="btn btn--primary" onClick={() => open({ kind: 'supplier', id: null, second: '', name: '' })}>
          {t('+ ADD SUPPLIER')}
        </button>
      </Can>

      {erasing && <EraseContact supplier={erasing} onClose={() => setErasing(null)} onErased={() => void load()} onAuthLost={onAuthLost} />}

      {form && (
        <Modal onClose={() => open(null)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <h2 className="modal__title">
              {form.id === null ? t('Add') : t('Edit')} {form.kind}
            </h2>
            {error && <div className="modal__error mono" role="alert">{error}</div>}
            <div className="modal__fields">
              <label className="field">
                <span className="field__label mono">{form.kind === 'warehouse' ? t('CODE') : t('EMAIL (OPTIONAL)')}</span>
                <input className="field__input" value={form.second} onChange={(e) => setForm({ ...form, second: e.target.value })} placeholder={form.kind === 'warehouse' ? t('VIE') : t('orders@…')} autoFocus />
                {message(secondField) && <span className="field__error mono" role="alert">{message(secondField)}</span>}
              </label>
              <label className="field">
                <span className="field__label mono">{t('NAME')}</span>
                <input className="field__input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                {message('name') && <span className="field__error mono" role="alert">{message('name')}</span>}
              </label>
            </div>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => open(null)}>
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

function Table({ head, rows, empty, level }: { head: string[]; rows: { id: number; cells: string[]; edit: () => void; erase?: () => void }[]; empty: string; level: 'edit' | 'manage' }) {
  return (
    <div className="table-wrap">
      <table className="table" style={{ minWidth: 420 }}>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} className="mono">
                {h}
              </th>
            ))}
            <th className="mono" aria-label={t('Actions')} />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              {row.cells.map((cell, i) => (
                <td key={i}>{cell}</td>
              ))}
              <td>
                <div className="table__rowactions">
                  <Can level={level}>
                    <button className="rowbtn mono" onClick={row.edit}>
                      {t('EDIT')}
                    </button>
                  </Can>
                  {row.erase && (
                    <Can level="manage">
                      <button className="rowbtn rowbtn--danger mono" onClick={row.erase}>
                        {t('ERASE CONTACT')}
                      </button>
                    </Can>
                  )}
                </div>
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td className="table__empty mono" colSpan={head.length + 1}>
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
