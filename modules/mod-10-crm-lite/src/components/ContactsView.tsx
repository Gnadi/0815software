import { useCallback, useEffect, useState } from 'react';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import type { ContactRow } from '../../shared/types';
import { api, ApiError, type CompanyOption } from '../api';
import { Field, Modal } from './ui';
import { Can } from '../access';

export function ContactsView({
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
      const params = new URLSearchParams();
      if (query) params.set('search', query);
      const data = await api.contacts(params, page, signal);
      setError('');
      return { items: data.contacts, total: data.total };
    },
    [query],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Failed to load contacts');
    },
    [onAuthLost],
  );
  const page = usePagedList<ContactRow>(fetchPage, query, onError);
  const contacts = page.items ?? [];

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">CONTACTS</div>
          <h1 className="resource__title">People</h1>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              + NEW CONTACT
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label="Search name, email, title"
          className="field__input toolbar__search"
          placeholder="Search name, email, title…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{page.total} CONTACTS</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>NAME</th>
              <th>TITLE</th>
              <th>COMPANY</th>
              <th>EMAIL</th>
              <th>DEALS</th>
              <th>OPEN FOLLOW-UPS</th>
            </tr>
          </thead>
          <tbody>
            {contacts.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  NO CONTACTS
                </td>
              </tr>
            )}
            {contacts.map((c) => (
              <tr key={c.id}>
                <td>
                  <button className="linklike" onClick={() => onOpen(c.id)}>
                    {c.name}
                  </button>
                </td>
                <td className="note-cell">{c.title ?? '—'}</td>
                <td>{c.company_name ?? '—'}</td>
                <td className="note-cell">{c.email ?? '—'}</td>
                <td className="table__num">{c.deal_count}</td>
                <td className="table__num">{c.open_followup_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />

      {creating && (
        <ContactEditor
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

export function ContactEditor({
  contact,
  onClose,
  onSaved,
  onAuthLost,
}: {
  contact?: { id: number; name: string; email: string | null; phone: string | null; title: string | null; company_id: number | null };
  onClose: () => void;
  onSaved: (id: number) => void;
  onAuthLost: () => void;
}) {
  const editing = contact !== undefined;
  const [name, setName] = useState(contact?.name ?? '');
  const [email, setEmail] = useState(contact?.email ?? '');
  const [phone, setPhone] = useState(contact?.phone ?? '');
  const [title, setTitle] = useState(contact?.title ?? '');
  const [companyId, setCompanyId] = useState(contact?.company_id ? String(contact.company_id) : '');
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        setCompanies((await api.companyOptions()).companies);
      } catch {
        /* ignore */
      }
    })();
  }, []);

  async function save() {
    setBusy(true);
    setError('');
    const payload = {
      name,
      email: email || null,
      phone: phone || null,
      title: title || null,
      company_id: companyId ? Number(companyId) : null,
    };
    try {
      const saved = editing ? await api.updateContact(contact!.id, payload) : await api.createContact(payload);
      onSaved(saved.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Save failed');
      setBusy(false);
    }
  }

  return (
    <Modal
      eyebrow={editing ? 'EDIT CONTACT' : 'NEW CONTACT'}
      title={editing ? contact!.name : 'Create a contact'}
      error={error}
      onClose={onClose}
      actions={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={busy}>
            CANCEL
          </button>
          <button className="btn btn--primary" onClick={() => void save()} disabled={busy}>
            {busy ? 'SAVING…' : 'SAVE'}
          </button>
        </>
      }
    >
      <div className="modal__fields">
        <Field label="NAME" required>
          <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <Field label="TITLE">
          <input className="field__input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="EMAIL">
          <input className="field__input" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="PHONE">
          <input className="field__input" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        <Field label="COMPANY">
          <select className="field__input" value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
            <option value="">— none —</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </Modal>
  );
}
