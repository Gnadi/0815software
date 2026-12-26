import { useState, type FormEvent } from 'react';
import type { FieldDef, ResourceDef } from '../../shared/resources';
import { api, ApiError, type Row } from '../api';
import { Modal } from './Modal';
import { DecimalInput } from './DecimalInput';
import { centsToInput, decimalText, parseDecimal, parseEurToCents } from '../numbers';
import { t } from '../i18n';
import { labelOf, optionText, refusalText } from '../resource-texts';

interface Props {
  resource: ResourceDef;
  /** null → create form, otherwise edit the given record. */
  record: Row | null;
  onClose: () => void;
  onSaved: () => void;
  onAuthLost: () => void;
}

function initialValue(field: FieldDef, record: Row | null): string {
  const raw = record?.[field.name];
  if (raw === null || raw === undefined) return '';
  if (field.type === 'money') return centsToInput(Number(raw));
  if (field.type === 'number') return decimalText(Number(raw));
  if (field.type === 'boolean') return raw ? 'true' : 'false';
  return String(raw);
}

export function RecordForm({ resource, record, onClose, onSaved, onAuthLost }: Props) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(resource.fields.map((f) => [f.name, initialValue(f, record)])),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function set(name: string, value: string) {
    setValues((prev) => ({ ...prev, [name]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setFieldErrors({});

    const payload: Record<string, unknown> = {};
    for (const field of resource.fields) {
      const raw = values[field.name] ?? '';
      if (raw === '') payload[field.name] = null;
      else if (field.type === 'number') payload[field.name] = parseDecimal(raw);
      else if (field.type === 'money') payload[field.name] = parseEurToCents(raw);
      else if (field.type === 'boolean') payload[field.name] = raw === 'true';
      else payload[field.name] = raw;
    }

    try {
      if (record) await api.update(resource.name, record.id, payload);
      else await api.create(resource.name, payload);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onAuthLost();
          return;
        }
        setFieldErrors(Object.fromEntries(err.details.map((d) => [d.field, refusalText(resource, d)])));
        setError(err.details.length > 0 ? '' : err.message);
      } else {
        setError(t('Request failed'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose}>
      <form className="modal__card" onSubmit={(e) => void submit(e)}>
        <div className="modal__eyebrow mono">
          {record ? t('EDIT · {name} #{id}', { name: labelOf(resource).toUpperCase(), id: record.id }) : t('NEW · {name}', { name: labelOf(resource).toUpperCase() })}
        </div>
        <h2 className="modal__title">{record ? t('Edit record') : t('Create record')}</h2>

        <div className="modal__fields">
          {resource.fields.map((field) => (
            <label key={field.name} className="field">
              <span className="field__label mono">
                {labelOf(field).toUpperCase()}
                {field.required && <span className="field__req"> *</span>}
              </span>
              {field.type === 'select' && field.options ? (
                <select
                  className="field__input"
                  value={values[field.name]}
                  onChange={(e) => set(field.name, e.target.value)}
                >
                  <option value="">—</option>
                  {field.options.map((opt) => (
                    <option key={opt} value={opt}>
                      {optionText(opt)}
                    </option>
                  ))}
                </select>
              ) : field.type === 'boolean' ? (
                <select
                  className="field__input"
                  value={values[field.name]}
                  onChange={(e) => set(field.name, e.target.value)}
                >
                  <option value="">—</option>
                  <option value="true">{t('yes')}</option>
                  <option value="false">{t('no')}</option>
                </select>
              ) : field.type === 'number' || field.type === 'money' ? (
                <DecimalInput value={values[field.name] ?? ''} onText={(text) => set(field.name, text)} money={field.type === 'money'} signed={field.type === 'number' && (field.min ?? -1) < 0} />
              ) : (
                <input
                  className="field__input"
                  type={field.type === 'date' ? 'date' : 'text'}
                  value={values[field.name]}
                  onChange={(e) => set(field.name, e.target.value)}
                />
              )}
              {fieldErrors[field.name] && (
                <span className="field__error mono" role="alert">{fieldErrors[field.name]}</span>
              )}
            </label>
          ))}
        </div>

        {error && <div className="modal__error mono" role="alert">{error}</div>}

        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('CANCEL')}
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? t('SAVING…') : record ? t('SAVE CHANGES') : t('CREATE →')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
