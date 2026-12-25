import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { FieldError } from '../../shared/types';
import { api, ApiError, type CustomerRow } from '../api';
import { fmtDate } from '../format';
import { Can } from '../access';
import { Modal } from './Modal';
import { t, tn } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

interface FormState {
  id: number | null;
  name: string;
  contact_person: string;
  email: string;
  vat_id: string;
  address: string;
}

const EMPTY: FormState = { id: null, name: '', contact_person: '', email: '', vat_id: '', address: '' };

export function CustomersView({ onAuthLost }: Props) {
  const [rows, setRows] = useState<CustomerRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      const { customers } = await api.customers(search.trim() || undefined, showArchived);
      if (asked !== latest.current) return;
      setRows(customers);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load customers'));
    }
  }, [search, showArchived, onAuthLost]);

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
        contact_person: form.contact_person.trim() || null,
        email: form.email.trim() || null,
        vat_id: form.vat_id.trim() || null,
        address: form.address.trim() || null,
      };
      if (form.id === null) await api.createCustomer(values);
      else await api.updateCustomer(form.id, values);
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

  async function act(action: () => Promise<unknown>) {
    try {
      await action();
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Request failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ OFF.02 · MASTER DATA')}</div>
          <h1 className="resource__title">{t('Customers')}</h1>
          <p className="resource__desc">{t('Name, contact person, address, email, VAT id. Customers with offers are archived, never deleted.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setForm({ ...EMPTY })}>
              {t('+ NEW CUSTOMER')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search name, contact, email, VAT id')}
          className="field__input toolbar__search"
          placeholder={t('Search name, contact, email, VAT id…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button
          className="toolbar__clear mono"
          onClick={() => setShowArchived((v) => !v)}
          style={showArchived ? { color: 'var(--fg)', borderColor: 'var(--line-strong)' } : undefined}
        >
          {showArchived ? t('HIDE ARCHIVED') : t('SHOW ARCHIVED')}
        </button>
        <span className="toolbar__count mono">{rows ? tn(rows.length, '{n} CUSTOMER', '{n} CUSTOMERS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('CONTACT')}</th>
              <th className="mono">{t('EMAIL')}</th>
              <th className="mono">{t('VAT ID')}</th>
              <th className="mono">{t('OFFERS')}</th>
              <th className="mono">{t('SINCE')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((c) => (
              <tr key={c.id} className={c.archived_at ? 'is-superseded' : ''}>
                <td>
                  {c.name}
                  {c.archived_at && <span className="badge mono badge--withdrawn" style={{ marginLeft: 8 }}>{t('ARCHIVED')}</span>}
                </td>
                <td className="table__id">{c.contact_person ?? '—'}</td>
                <td className="table__id">{c.email ?? '—'}</td>
                <td className="mono table__id">{c.vat_id ?? '—'}</td>
                <td className="table__num mono">{c.offer_count}</td>
                <td className="mono table__id">{fmtDate(c.created_at)}</td>
                <td>
                  <div className="table__rowactions">
                    <Can>
                      <button
                        className="rowbtn mono"
                        onClick={() =>
                          setForm({
                            id: c.id,
                            name: c.name,
                            contact_person: c.contact_person ?? '',
                            email: c.email ?? '',
                            vat_id: c.vat_id ?? '',
                            address: c.address ?? '',
                          })
                        }
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    {c.archived_at ? (
                      <Can>
                        <button className="rowbtn mono" onClick={() => void act(() => api.unarchiveCustomer(c.id))}>
                          {t('UNARCHIVE')}
                        </button>
                      </Can>
                    ) : c.offer_count > 0 ? (
                      <Can>
                        <button className="rowbtn mono" onClick={() => void act(() => api.archiveCustomer(c.id))}>
                          {t('ARCHIVE')}
                        </button>
                      </Can>
                    ) : (
                      <Can>
                        <button
                          className="rowbtn rowbtn--danger mono"
                          onClick={() => {
                            if (window.confirm(t('Delete {name}?', { name: c.name }))) void act(() => api.deleteCustomer(c.id));
                          }}
                        >
                          {t('DELETE')}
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
                  {t('NO CUSTOMERS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {form && (
        <Modal onClose={() => setForm(null)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <div className="modal__eyebrow mono">{form.id === null ? t('NEW CUSTOMER') : t('EDIT CUSTOMER')}</div>
            <h2 className="modal__title">{form.id === null ? t('Create customer') : form.name}</h2>
            {formError && <div className="modal__error mono" role="alert">{formError}</div>}
            {fieldErrors.length > 0 && (
              <div className="modal__error mono" role="alert">
                {fieldErrors.map((e) => `${e.field}: ${e.message}`).join(' · ')}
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
                <span className="field__label mono">{t('CONTACT PERSON')}</span>
                <input
                  className="field__input"
                  value={form.contact_person}
                  onChange={(e) => setForm({ ...form, contact_person: e.target.value })}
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
              <label className="field">
                <span className="field__label mono">{t('VAT ID')}</span>
                <input
                  className="field__input"
                  value={form.vat_id}
                  onChange={(e) => setForm({ ...form, vat_id: e.target.value })}
                />
              </label>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">{t('ADDRESS')}</span>
                <textarea
                  className="field__input"
                  rows={3}
                  value={form.address}
                  onChange={(e) => setForm({ ...form, address: e.target.value })}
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
