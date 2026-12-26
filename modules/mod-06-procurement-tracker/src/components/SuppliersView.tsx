import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { FieldError, SupplierRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate } from '../format';
import { Can } from '../access';
import { EraseContact } from './EraseContact';
import { Modal } from './Modal';
import { t, tn } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

interface FormState {
  id: number | null;
  name: string;
  contact: string;
  email: string;
  notes: string;
}

const EMPTY: FormState = { id: null, name: '', contact: '', email: '', notes: '' };

export function SuppliersView({ onAuthLost }: Props) {
  const [rows, setRows] = useState<SupplierRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);
  const [erasing, setErasing] = useState<SupplierRow | null>(null);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      const { suppliers } = await api.suppliers(search.trim() || undefined);
      if (asked !== latest.current) return;
      setRows(suppliers);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load suppliers'));
    }
  }, [search, onAuthLost]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 150);
    return () => clearTimeout(timer);
  }, [load]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setFormError('');
    setFieldErrors([]);
    try {
      const values = {
        name: form.name,
        contact: form.contact.trim() || null,
        email: form.email.trim() || null,
        notes: form.notes.trim() || null,
      };
      if (form.id === null) await api.createSupplier(values);
      else await api.updateSupplier(form.id, values);
      setForm(null);
      await load();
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

  async function remove(supplier: SupplierRow) {
    if (!window.confirm(t('Delete {name}?', { name: supplier.name }))) return;
    try {
      await api.deleteSupplier(supplier.id);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Delete failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ PRC.03 · MASTER DATA')}</div>
          <h1 className="resource__title">{t('Suppliers')}</h1>
          <p className="resource__desc">{t('Who you invite to RFQs and order from — name, contact, email, notes.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setForm({ ...EMPTY })}>
              {t('+ NEW SUPPLIER')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search name, contact, email')}
          className="field__input toolbar__search"
          placeholder={t('Search name, contact, email…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{rows ? tn(rows.length, '{n} SUPPLIER', '{n} SUPPLIERS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('CONTACT')}</th>
              <th className="mono">{t('EMAIL')}</th>
              <th className="mono">{t('RFQS')}</th>
              <th className="mono">{t('POS{#purchase orders}')}</th>
              <th className="mono">{t('SINCE')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((s) => (
              <tr key={s.id}>
                <td className="table__text">{s.name}</td>
                <td className="table__id">{s.contact ?? '—'}</td>
                <td className="table__id">{s.email ?? '—'}</td>
                <td className="table__num mono">{s.rfq_count}</td>
                <td className="table__num mono">{s.po_count}</td>
                <td className="mono table__id">{fmtDate(s.created_at)}</td>
                <td>
                  <div className="table__rowactions" style={{ flexWrap: 'wrap' }}>
                    <Can>
                      <button
                        className="rowbtn mono"
                        onClick={() =>
                          setForm({
                            id: s.id,
                            name: s.name,
                            contact: s.contact ?? '',
                            email: s.email ?? '',
                            notes: s.notes ?? '',
                          })
                        }
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    {/* One nobody refers to is deleted, contact and all; any other stays and loses its person. */}
                    {s.rfq_count === 0 && s.po_count === 0 ? (
                      <Can>
                        <button className="rowbtn rowbtn--danger mono" onClick={() => void remove(s)}>
                          {t('DELETE')}
                        </button>
                      </Can>
                    ) : (
                      <Can level="manage">
                        <button className="rowbtn rowbtn--danger mono" onClick={() => setErasing(s)}>
                          {t('ERASE CONTACT')}
                        </button>
                      </Can>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO SUPPLIERS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {erasing && <EraseContact supplier={erasing} onClose={() => setErasing(null)} onErased={() => void load()} onAuthLost={onAuthLost} />}

      {form && (
        <Modal onClose={() => setForm(null)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <div className="modal__eyebrow mono">{form.id === null ? t('NEW SUPPLIER') : t('EDIT SUPPLIER')}</div>
            <h2 className="modal__title">{form.id === null ? t('Create supplier') : form.name}</h2>
            {formError && <div className="modal__error mono" role="alert">{formError}</div>}
            {fieldErrors.length > 0 && (
              <div className="modal__error mono" role="alert">
                {fieldErrors.map((e) => e.message).join(' · ')}
              </div>
            )}
            <div className="modal__fields">
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">
                  {t('NAME')} <span className="field__req">*</span>
                </span>
                <input
                  className="field__input"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  autoFocus
                />
              </label>
              <label className="field">
                <span className="field__label mono">{t('CONTACT')}</span>
                <input
                  className="field__input"
                  value={form.contact}
                  onChange={(e) => setForm({ ...form, contact: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label mono">{t('EMAIL')}</span>
                <input
                  className="field__input"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </label>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">{t('NOTES')}</span>
                <textarea
                  className="field__input"
                  rows={3}
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                />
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
