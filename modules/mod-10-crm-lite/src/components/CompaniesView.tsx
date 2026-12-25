import { useCallback, useState } from 'react';
import type { Company, CompanyRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { Field, Modal } from './ui';
import { Can } from '../access';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { t, tn } from '../i18n';

export function CompaniesView({
  onOpen,
  onAuthLost,
}: {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}) {
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.companies(query, page, signal);
      setError('');
      return { items: data.companies, total: data.total };
    },
    [query],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load companies'));
    },
    [onAuthLost],
  );
  const page = usePagedList<CompanyRow>(fetchPage, query, onError);
  const companies = page.items ?? [];

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('COMPANIES')}</div>
          <h1 className="resource__title">{t('Accounts')}</h1>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              {t('+ NEW COMPANY')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search name or domain')}
          className="field__input toolbar__search"
          placeholder={t('Search name or domain…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{tn(page.total, '{n} COMPANY', '{n} COMPANIES')}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('NAME')}</th>
              <th>{t('DOMAIN')}</th>
              <th>{t('CONTACTS')}</th>
              <th>{t('DEALS')}</th>
            </tr>
          </thead>
          <tbody>
            {companies.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={4}>
                  {t('NO COMPANIES')}
                </td>
              </tr>
            )}
            {companies.map((c) => (
              <tr key={c.id}>
                <td>
                  <button className="linklike" onClick={() => onOpen(c.id)}>
                    {c.name}
                  </button>
                </td>
                <td className="note-cell">{c.domain ?? '—'}</td>
                <td className="table__num">{c.contact_count}</td>
                <td className="table__num">{c.deal_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />

      {creating && (
        <CompanyEditor
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            setCreating(false);
            onOpen(id);
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}

export function CompanyEditor({
  company,
  onClose,
  onSaved,
  onAuthLost,
}: {
  company?: Company;
  onClose: () => void;
  onSaved: (id: number) => void;
  onAuthLost: () => void;
}) {
  const editing = company !== undefined;
  const [name, setName] = useState(company?.name ?? '');
  const [domain, setDomain] = useState(company?.domain ?? '');
  const [notes, setNotes] = useState(company?.notes ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    setError('');
    const payload = { name, domain: domain || null, notes: notes || null };
    try {
      const saved = editing ? await api.updateCompany(company!.id, payload) : await api.createCompany(payload);
      onSaved(saved.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Save failed'));
      setBusy(false);
    }
  }

  return (
    <Modal
      eyebrow={editing ? t('EDIT COMPANY') : t('NEW COMPANY')}
      title={editing ? company!.name : t('Create a company')}
      error={error}
      onClose={onClose}
      actions={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={busy}>
            {t('CANCEL')}
          </button>
          <button className="btn btn--primary" onClick={() => void save()} disabled={busy}>
            {busy ? t('SAVING…') : t('SAVE')}
          </button>
        </>
      }
    >
      <div className="modal__fields">
        <Field label={t('NAME')} required>
          <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <Field label={t('DOMAIN')}>
          <input className="field__input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={t('example.com')} />
        </Field>
      </div>
      <Field label={t('NOTES')}>
        <textarea className="field__input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
    </Modal>
  );
}
