import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  MATTER_ROLE_RANK,
  MATTER_ROLES,
  type DocumentSummary,
  type MatterMember,
  type MatterRole,
  type MatterSummary,
  type RetentionClass,
  type UserProfile,
  type UserRef,
} from '../../shared/types';
import { api, ApiError, errorText } from '../api';
import { formatDate, matterRole } from '../format';
import { Pager } from './Pager';
import { t } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  id: number;
  user: UserProfile;
  onBack: () => void;
  onOpenDocument: (id: number) => void;
  onAuthLost: () => void;
}

export function MatterDetail({ id, user, onBack, onOpenDocument, onAuthLost }: Props) {
  const [matter, setMatter] = useState<MatterSummary | null>(null);
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [docOffset, setDocOffset] = useState(0);
  const [docTotal, setDocTotal] = useState(0);
  const [members, setMembers] = useState<MatterMember[]>([]);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      const [{ matter: m }, docs, { members: mem }] = await Promise.all([
        api.matter(id),
        api.documents({ matter: id }, { limit: PAGE_SIZE, offset: docOffset }),
        api.members(id),
      ]);
      if (asked !== latest.current) return;
      setMatter(m);
      setDocuments(docs.documents);
      setDocTotal(docs.total);
      setMembers(mem);
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else if (err instanceof ApiError && err.status === 404) setNotFound(true);
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [id, docOffset, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  if (notFound) {
    return (
      <>
        <button className="backlink mono" onClick={onBack}>
          {t('← MATTERS')}
        </button>
        <p className="detail__none mono">{t('MATTER NOT FOUND')}</p>
      </>
    );
  }
  if (!matter) return <div className="boot mono">{t('LOADING…')}</div>;

  const canEdit = MATTER_ROLE_RANK[matter.role] >= MATTER_ROLE_RANK.editor;
  const canOwn = MATTER_ROLE_RANK[matter.role] >= MATTER_ROLE_RANK.owner;

  return (
    <>
      <button className="backlink mono" onClick={onBack}>
        {t('← MATTERS')}
      </button>
      <div className="page__head">
        <div className="page__eyebrow mono">{t('{key} · YOUR ROLE {role}', { key: matter.key, role: matterRole(matter.role).toUpperCase() })}</div>
        <h1 className="page__title">{matter.name}</h1>
        {matter.description && <p className="page__desc">{matter.description}</p>}
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      {canEdit && <UploadForm matterId={id} onDone={() => void load()} />}

      <h2 className="detail__heading mono">{t('DOCUMENTS ({docTotal})', { docTotal })}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Title')}</th>
              <th>{t('Tags')}</th>
              <th className="table__num">{t('Version')}</th>
              <th>{t('Updated')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {documents.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  {t('NO DOCUMENTS')}
                </td>
              </tr>
            )}
            {documents.map((d) => (
              <tr key={d.id} className="table__row-link" onClick={() => onOpenDocument(d.id)}>
                <td><button type="button" className="linklike">{d.title}</button></td>
                <td>
                  {d.tags.map((name) => (
                    <span key={name} className="tag mono">
                      {name}
                    </span>
                  ))}
                </td>
                <td className="table__num">v{d.current_version}</td>
                <td className="mono">{formatDate(d.updated_at)}</td>
                <td className="table__arrow">→</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={docOffset} limit={PAGE_SIZE} total={docTotal} onOffset={setDocOffset} />

      <h2 className="detail__heading mono">{t('RETENTION')}</h2>
      <MatterRetention matter={matter} canOwn={canOwn} onChange={() => void load()} />

      <h2 className="detail__heading mono">{t('MEMBERS ({count})', { count: members.length })}</h2>
      <MembersPanel
        matterId={id}
        members={members}
        canManage={canOwn}
        currentUserId={user.id}
        onChange={() => void load()}
      />
    </>
  );
}

function UploadForm({ matterId, onDone }: { matterId: number; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setError(t('Choose a file'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.uploadDocument(matterId, file, title || file.name);
      setTitle('');
      if (fileRef.current) fileRef.current.value = '';
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Upload failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card card--form" onSubmit={(e) => void submit(e)}>
      <div className="formrow">
        <label className="field field--grow">
          <span className="field__label mono">{t('NEW DOCUMENT TITLE')}</span>
          <input className="field__input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('Defaults to file name')} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('FILE')}</span>
          <input className="field__input field__input--file" type="file" ref={fileRef} />
        </label>
      </div>
      {error && <div className="login__error mono" role="alert">{error}</div>}
      <button className="btn btn--primary" type="submit" disabled={busy}>
        {busy ? t('UPLOADING…') : t('UPLOAD DOCUMENT')}
      </button>
    </form>
  );
}

function MembersPanel({
  matterId,
  members,
  canManage,
  currentUserId,
  onChange,
}: {
  matterId: number;
  members: MatterMember[];
  canManage: boolean;
  currentUserId: number;
  onChange: () => void;
}) {
  const [users, setUsers] = useState<UserRef[]>([]);
  const [pickUser, setPickUser] = useState('');
  const [pickRole, setPickRole] = useState<MatterRole>('viewer');
  const [error, setError] = useState('');

  useEffect(() => {
    if (canManage) void api.users().then(({ users: u }) => setUsers(u)).catch(() => setUsers([]));
  }, [canManage]);

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!pickUser) return;
    setError('');
    try {
      await api.addMember(matterId, Number(pickUser), pickRole);
      setPickUser('');
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  async function remove(userId: number, name: string) {
    if (!window.confirm(t('Take {name} off this matter? They lose access to its documents at once.', { name }))) return;
    setError('');
    try {
      await api.removeMember(matterId, userId);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  const memberIds = new Set(members.map((m) => m.user_id));
  const candidates = users.filter((u) => !memberIds.has(u.id) && u.disabled_at === null);

  return (
    <div className="table-wrap">
      <table className="table table--tight">
        <thead>
          <tr>
            <th>{t('Name')}</th>
            <th>{t('Username')}</th>
            <th>{t('Role')}</th>
            {canManage && <th />}
          </tr>
        </thead>
        <tbody>
          {members.map((m) => (
            <tr key={m.user_id}>
              <td>{m.name}</td>
              <td className="mono">{m.username}</td>
              <td>
                <span className="badge">{matterRole(m.role)}</span>
              </td>
              {canManage && (
                <td>
                  {m.user_id !== currentUserId && (
                    <button className="rowbtn" onClick={() => void remove(m.user_id, m.name)}>
                      {t('REMOVE')}
                    </button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {canManage && (
        <form className="memberadd" onSubmit={(e) => void add(e)}>
          <select aria-label={t('Add member')} className="field__input toolbar__select" value={pickUser} onChange={(e) => setPickUser(e.target.value)}>
            <option value="">{t('Add member…')}</option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name} ({u.username})
              </option>
            ))}
          </select>
          <select aria-label={t('Role')} className="field__input toolbar__select" value={pickRole} onChange={(e) => setPickRole(e.target.value as MatterRole)}>
            {MATTER_ROLES.map((r) => (
              <option key={r} value={r}>
                {matterRole(r)}
              </option>
            ))}
          </select>
          <button className="btn btn--primary" type="submit" disabled={!pickUser}>
            {t('ADD')}
          </button>
          {error && <span className="login__error mono" role="alert">{error}</span>}
        </form>
      )}
    </div>
  );
}

/** The class new documents in this matter get — its owners choose it. */
function MatterRetention({ matter, canOwn, onChange }: { matter: MatterSummary; canOwn: boolean; onChange: () => void }) {
  const [classes, setClasses] = useState<RetentionClass[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    void api.retentionClasses().then((r) => setClasses(r.classes)).catch(() => setClasses([]));
  }, []);

  const current = classes.find((c) => c.id === matter.retention_class_id);
  async function choose(value: string) {
    setError('');
    try {
      await api.setMatterRetention(matter.id, value ? Number(value) : null);
      onChange();
    } catch (err) {
      setError(errorText(err, t('Failed')));
    }
  }

  return (
    <div className="card">
      {canOwn ? (
        <label className="field">
          <span className="field__label mono">{t('CLASS FOR NEW DOCUMENTS')}</span>
          <select className="field__input" value={matter.retention_class_id ?? ''} onChange={(e) => void choose(e.target.value)}>
            <option value="">{t('None')}</option>
            {classes.map((c) => (
              <option key={c.id} value={c.id}>
                {t('{name} · {years} years', { name: c.name, years: c.years })}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="detail__hint">{current ? t('New documents get: {name} ({years} years).', { name: current.name, years: current.years }) : t('New documents get: no retention class.')}</p>
      )}
      {current?.basis && <p className="detail__hint">{current.basis}</p>}
      {error && <div className="login__error mono" role="alert">{error}</div>}
    </div>
  );
}
