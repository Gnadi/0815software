import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { CreditorHistoryEntry, CreditorRow, FieldError } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtEur } from '../format';
import { Can, useCan } from '../access';
import { Modal } from './Modal';
import { fieldName } from '../field-names';
import { fmtDate, fmtDateTime } from '../when';
import { t, tn, verbatim } from '../i18n';

/**
 * CREDITORS — the people we pay, and the accounts we pay them into.
 *
 * The IBAN is the whole point of the screen, so the server checks its country,
 * length and check digits before it is ever stored and the message comes back
 * onto the field. It is the last moment a typo is free: after a payment file
 * has been uploaded, a wrong IBAN is a recall request and a lawyer.
 *
 * A changed IBAN is also how payments are redirected, so only `manage` may
 * change one, every change is on the creditor's history, and the creditor's
 * bills wait for a second person's confirmation before a run will pay them.
 */

interface Props {
  onAuthLost: () => void;
}

interface FormState {
  id: number | null;
  name: string;
  iban: string;
  bic: string;
  note: string;
  /** The account as stored, to tell a bank-account change from a rename. */
  storedIban: string;
  storedBic: string;
}

const FIELD_LABEL: Record<CreditorHistoryEntry['field'], string> = { name: t('NAME'), iban: t('IBAN'), bic: t('BIC'), note: t('NOTE') };
const EVENT_LABEL: Record<CreditorHistoryEntry['event'], string> = { created: t('CREATED'), changed: t('CHANGED'), confirmed: t('ACCOUNT CONFIRMED'), deleted: t('DELETED') };

const EMPTY: FormState = { id: null, name: '', iban: '', bic: '', note: '', storedIban: '', storedBic: '' };

/** The way a person types an IBAN or BIC is not a change of it. */
const compact = (value: string): string => value.replace(/\s+/g, '').toUpperCase();

export function CreditorsView({ onAuthLost }: Props) {
  const [rows, setRows] = useState<CreditorRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ creditor: CreditorRow; rows: CreditorHistoryEntry[] } | null>(null);
  const canManage = useCan('manage');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      const { creditors } = await api.creditors(search.trim() || undefined);
      if (asked !== latest.current) return;
      setRows(creditors);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load creditors'));
    }
  }, [search, onAuthLost]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 150);
    return () => clearTimeout(timer);
  }, [load]);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setFormError('');
    setFieldErrors([]);
    try {
      const values = {
        name: form.name,
        iban: form.iban,
        bic: form.bic.trim() || null,
        note: form.note.trim() || null,
      };
      if (form.id === null) await api.createCreditor(values);
      else {
        // The account goes through its own route (manage only), then the rest.
        const moved = compact(form.iban) !== compact(form.storedIban) || compact(form.bic) !== compact(form.storedBic);
        if (moved) await api.changeCreditorBankAccount(form.id, { iban: values.iban, bic: values.bic });
        await api.updateCreditor(form.id, { name: values.name, note: values.note });
      }
      setForm(null);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setFormError(err instanceof Error ? err.message : t('Request failed'));
      if (err instanceof ApiError) setFieldErrors(err.details);
    } finally {
      setBusy(false);
    }
  }

  async function showHistory(creditor: CreditorRow): Promise<void> {
    try {
      const { history: rows } = await api.creditorHistory(creditor.id);
      setHistory({ creditor, rows });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the history'));
    }
  }

  async function confirmAccount(creditor: CreditorRow): Promise<void> {
    if (!window.confirm(t('Confirm that {iban} is {name}\'s account? Check it with them on a number you already had.', { iban: creditor.iban, name: creditor.name }))) return;
    try {
      await api.confirmCreditorBankAccount(creditor.id);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Confirmation failed'));
    }
  }

  async function remove(creditor: CreditorRow): Promise<void> {
    if (!window.confirm(t('Delete {name}?', { name: creditor.name }))) return;
    try {
      await api.deleteCreditor(creditor.id);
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
          <div className="resource__eyebrow mono">{t('§ INV.05 · MASTER DATA')}</div>
          <h1 className="resource__title">{t('Creditors')}</h1>
          <p className="resource__desc">
            {t('Who we pay, and into which account. IBANs are validated on entry — country, length and check digits.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setForm({ ...EMPTY })}>
              {t('+ NEW CREDITOR')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search name or IBAN')}
          className="field__input toolbar__search"
          placeholder={t('Search name or IBAN…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{rows ? tn(rows.length, '{n} CREDITOR', '{n} CREDITORS') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('IBAN')}</th>
              <th className="mono">{t('BIC')}</th>
              <th className="mono">{t('BILLS')}</th>
              <th className="mono table__num">{t('STILL OWED')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td className="mono table__id">
                  {c.iban}
                  {c.bank_hold && (
                    <div>
                      <span
                        className="badge mono badge--overdue"
                        title={t('Changed by {person} on {date}', { person: c.bank_hold.changed_by, date: fmtDate(c.bank_hold.changed_at) })}
                      >
                        {t('NEW ACCOUNT · HELD UNTIL {date}', { date: fmtDate(c.bank_hold.held_until) })}
                      </span>
                    </div>
                  )}
                </td>
                <td className="mono table__id">{c.bic ?? '—'}</td>
                <td className="table__num mono">{c.bill_count}</td>
                <td className="table__num">{fmtEur(c.open_cents)}</td>
                <td>
                  <div className="table__rowactions">
                    <button className="rowbtn mono" onClick={() => void showHistory(c)}>
                      {t('HISTORY')}
                    </button>
                    {c.bank_hold && (
                      <Can level="manage">
                        <button
                          className="rowbtn mono"
                          title={t('A second person checks the new account; its bills are held until then')}
                          onClick={() => void confirmAccount(c)}
                        >
                          {t('CONFIRM ACCOUNT')}
                        </button>
                      </Can>
                    )}
                    <Can>
                      <button
                        className="rowbtn mono"
                        onClick={() =>
                          setForm({
                            id: c.id,
                            name: c.name,
                            iban: c.iban,
                            bic: c.bic ?? '',
                            note: c.note ?? '',
                            storedIban: c.iban,
                            storedBic: c.bic ?? '',
                          })
                        }
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    <Can>
                      <button
                        className="rowbtn rowbtn--danger mono"
                        disabled={c.bill_count > 0}
                        title={c.bill_count > 0 ? t('Creditors with bills cannot be deleted') : undefined}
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
                  {t('NO CREDITORS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {form && (
        <Modal onClose={() => setForm(null)}>
          <form className="modal__card" onSubmit={(e) => void submit(e)}>
            <div className="modal__eyebrow mono">{form.id === null ? t('NEW CREDITOR') : t('EDIT CREDITOR')}</div>
            <h2 className="modal__title">{form.id === null ? t('Create creditor') : form.name}</h2>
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
                <span className="field__label mono">
                  {t('IBAN')} <span className="field__req">*</span>
                </span>
                <input
                  className="field__input mono"
                  placeholder={verbatim('AT61 1904 3002 3457 3201')}
                  disabled={form.id !== null && !canManage}
                  title={form.id !== null && !canManage ? t('Changing the account needs manage') : undefined}
                  value={form.iban}
                  onChange={(e) => setForm({ ...form, iban: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label mono">{t('BIC')}</span>
                <input
                  className="field__input mono"
                  placeholder={t('optional inside the EEA')}
                  disabled={form.id !== null && !canManage}
                  value={form.bic}
                  onChange={(e) => setForm({ ...form, bic: e.target.value })}
                />
              </label>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="field__label mono">{t('NOTE')}</span>
                <textarea
                  className="field__input"
                  rows={2}
                  value={form.note}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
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

      {history && (
        <Modal onClose={() => setHistory(null)}>
          <div className="modal__card">
            <div className="modal__eyebrow mono">{t('HISTORY')}</div>
            <h2 className="modal__title">{history.creditor.name}</h2>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th className="mono">{t('WHEN')}</th>
                    <th className="mono">{t('WHO')}</th>
                    <th className="mono">{t('WHAT')}</th>
                    <th className="mono">{t('BEFORE')}</th>
                    <th className="mono">{t('AFTER')}</th>
                  </tr>
                </thead>
                <tbody>
                  {history.rows.map((h) => (
                    <tr key={h.id}>
                      <td className="mono">{fmtDateTime(h.at)}</td>
                      <td>{h.actor}</td>
                      <td className="mono">
                        {h.event === 'confirmed' ? EVENT_LABEL.confirmed : `${EVENT_LABEL[h.event]} · ${FIELD_LABEL[h.field]}`}
                      </td>
                      <td className="mono table__id">{h.old_value ?? '—'}</td>
                      <td className="mono table__id">{h.new_value ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setHistory(null)}>
                {t('CLOSE')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
