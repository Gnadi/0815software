import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { FieldError } from '../../shared/types';
import { api, ApiError, type CustomerRow } from '../api';
import { fieldName } from '../field-names';
import { fmtDate } from '../format';
import { Can } from '../access';
import { Modal } from './Modal';
import { t, tn } from '../i18n';

interface Props {
  onOpenLedger: (id: number) => void;
  onAuthLost: () => void;
}

interface FormState {
  id: number | null;
  name: string;
  email: string;
  vat_id: string;
  address: string;
  street: string;
  postcode: string;
  city: string;
  country_code: string;
  buyer_reference: string;
  einvoice_address: string;
  debtor_account: string;
  supplier_number: string;
  registration: string;
  einvoice_format: string;
}

const EMPTY: FormState = {
  id: null, name: '', email: '', vat_id: '', address: '', street: '', postcode: '', city: '',
  country_code: '', buyer_reference: '', einvoice_address: '', debtor_account: '', supplier_number: '',
  registration: '', einvoice_format: '',
};

/**
 * What this customer has to receive. Set to a format, a draft is only sent
 * once it renders in it — after sending, nothing in it can be completed.
 */
const EINVOICE_FORMATS: { value: string; label: string }[] = [
  { value: '', label: t('Not decided — show readiness, do not check') },
  { value: 'xrechnung', label: t('XRechnung (German public sector, B2B)') },
  { value: 'zugferd', label: t('ZUGFeRD (PDF/A-3 with EN 16931 XML, B2B)') },
  { value: 'ebinterface', label: t('ebInterface 6.1 (Austria)') },
  { value: 'none', label: t('None (consumers, abroad, small amounts)') },
];

/** The e-invoice fields, optional: empty ones are read from the address block. */
const EINVOICE_FIELDS: { key: keyof FormState; label: string; placeholder?: string }[] = [
  { key: 'street', label: t('STREET'), placeholder: t('from the address') },
  { key: 'postcode', label: t('POSTCODE'), placeholder: t('from the address') },
  { key: 'city', label: t('CITY'), placeholder: t('from the address') },
  { key: 'country_code', label: t('COUNTRY (ISO)'), placeholder: t('DE, AT … — else from the VAT id') },
  { key: 'buyer_reference', label: t('BUYER REFERENCE · LEITWEG-ID · AUFTRAGSREFERENZ'), placeholder: t('required for XRechnung and the Austrian federal government') },
  { key: 'supplier_number', label: t('OUR SUPPLIER NUMBER (LIEFERANTENNUMMER)'), placeholder: t('assigned by the customer — required by the Austrian federal government; identifies us in XRechnung and ZUGFeRD too (BT-29)') },
  { key: 'registration', label: t('REGISTER NUMBER (BT-47)'), placeholder: t('HRB 12345 — identifies a customer without a VAT id for domestic reverse charge') },
  { key: 'einvoice_address', label: t('E-INVOICE ADDRESS'), placeholder: t('email, Leitweg-ID or Peppol ID like 0088:4000001000005 — empty → email') },
  { key: 'debtor_account', label: t('DEBTOR ACCOUNT (DATEV / BMD)'), placeholder: t('empty → numbered') },
];

export function CustomersView({ onOpenLedger, onAuthLost }: Props) {
  const [rows, setRows] = useState<CustomerRow[] | null>(null);
  const [search, setSearch] = useState('');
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
      const { customers } = await api.customers(search.trim() || undefined);
      if (asked !== latest.current) return;
      setRows(customers);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load customers'));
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
        email: form.email.trim() || null,
        vat_id: form.vat_id.trim() || null,
        address: form.address.trim() || null,
        street: form.street.trim() || null,
        postcode: form.postcode.trim() || null,
        city: form.city.trim() || null,
        country_code: form.country_code.trim() || null,
        buyer_reference: form.buyer_reference.trim() || null,
        einvoice_address: form.einvoice_address.trim() || null,
        debtor_account: form.debtor_account.trim() || null,
        supplier_number: form.supplier_number.trim() || null,
        registration: form.registration.trim() || null,
        einvoice_format: form.einvoice_format || null,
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

  async function remove(customer: CustomerRow) {
    if (!window.confirm(t('Delete {name}?', { name: customer.name }))) return;
    try {
      await api.deleteCustomer(customer.id);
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
          <div className="resource__eyebrow mono">{t('§ INV.02 · MASTER DATA')}</div>
          <h1 className="resource__title">{t('Customers')}</h1>
          <p className="resource__desc">{t('Name, address, email, VAT id — and a full statement per customer.')}</p>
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
        <input aria-label={t('Search name, email, VAT id')}
          className="field__input toolbar__search"
          placeholder={t('Search name, email, VAT id…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{rows ? tn(rows.length, '{n} CUSTOMER', '{n} CUSTOMERS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('EMAIL')}</th>
              <th className="mono">{t('VAT ID')}</th>
              <th className="mono">{t('INVOICES')}</th>
              <th className="mono">{t('SINCE')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((c) => (
              <tr key={c.id}>
                <td>
                  <button className="linklike" onClick={() => onOpenLedger(c.id)}>
                    {c.name}
                  </button>
                </td>
                <td className="table__id">{c.email ?? '—'}</td>
                <td className="mono table__id">{c.vat_id ?? '—'}</td>
                <td className="table__num mono">{c.invoice_count}</td>
                <td className="mono table__id">{fmtDate(c.created_at)}</td>
                <td>
                  <div className="table__rowactions">
                    <button className="rowbtn mono" onClick={() => onOpenLedger(c.id)}>
                      {t('LEDGER')}
                    </button>
                    <Can>
                      <button
                        className="rowbtn mono"
                        onClick={() =>
                          setForm({
                            id: c.id,
                            name: c.name,
                            email: c.email ?? '',
                            vat_id: c.vat_id ?? '',
                            address: c.address ?? '',
                            street: c.street ?? '',
                            postcode: c.postcode ?? '',
                            city: c.city ?? '',
                            country_code: c.country_code ?? '',
                            buyer_reference: c.buyer_reference ?? '',
                            einvoice_address: c.einvoice_address ?? '',
                            debtor_account: c.debtor_account === null || c.debtor_account === undefined ? '' : String(c.debtor_account),
                            supplier_number: c.supplier_number ?? '',
                            registration: c.registration ?? '',
                            einvoice_format: c.einvoice_format ?? '',
                          })
                        }
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    <Can>
                      <button
                        className="rowbtn rowbtn--danger mono"
                        disabled={c.invoice_count > 0}
                        title={c.invoice_count > 0 ? t('Customers with invoices cannot be deleted') : undefined}
                        onClick={() => void remove(c)}
                      >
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
                {fieldErrors.map((e) => `${fieldName(e.field)}: ${e.message}`).join(' · ')}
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
              <div className="field__label mono" style={{ gridColumn: '1 / -1', marginTop: 8 }}>
                {t('E-INVOICE (XRECHNUNG / ZUGFERD / EBINTERFACE) · OPTIONAL')}
              </div>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">{t('E-INVOICE FORMAT')}</span>
                <select
                  className="field__input"
                  value={form.einvoice_format}
                  onChange={(e) => setForm({ ...form, einvoice_format: e.target.value })}
                >
                  {EINVOICE_FORMATS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>
              {EINVOICE_FIELDS.map((f) => (
                <label key={f.key} className="field">
                  <span className="field__label mono">{f.label}</span>
                  <input
                    className="field__input"
                    value={form[f.key] as string}
                    placeholder={f.placeholder}
                    onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                  />
                </label>
              ))}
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
