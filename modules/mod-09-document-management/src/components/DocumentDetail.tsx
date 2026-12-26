import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  formatBytes,
  MATTER_ROLE_RANK,
  type DocumentDetail as DetailData,
  type DocumentVersion,
  type RetentionClass,
  type RetentionInfo,
  type ShareLink,
} from '../../shared/types';
import { api, ApiError, downloadUrl, errorText, previewUrl } from '../api';
import { eventText, formatDate, formatDateTime } from '../format';
import { Preview } from './Preview';
import { said, t, tn, verbatim } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onOpenMatter: (id: number) => void;
  onAuthLost: () => void;
}

export function DocumentDetail({ id, onBack, onOpenMatter, onAuthLost }: Props) {
  const [data, setData] = useState<DetailData | null>(null);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);
  const [shown, setShown] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.document(id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else if (err instanceof ApiError && err.status === 404) setNotFound(true);
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  if (notFound) {
    return (
      <>
        <button className="backlink mono" onClick={onBack}>
          {t('← DOCUMENTS')}
        </button>
        <p className="detail__none mono">{t('DOCUMENT NOT FOUND')}</p>
      </>
    );
  }
  if (!data) return <div className="boot mono">{t('LOADING…')}</div>;

  const { document: doc, versions, activity, matter_role } = data;
  const canEdit = MATTER_ROLE_RANK[matter_role] >= MATTER_ROLE_RANK.editor;
  const canOwn = MATTER_ROLE_RANK[matter_role] >= MATTER_ROLE_RANK.owner;
  const current = doc.current_version;
  const previewed = versions.find((v) => v.version_no === (shown ?? current)) ?? versions[versions.length - 1]!;

  async function del() {
    if (!window.confirm(t('Soft-delete this document? History is retained but it will be hidden.'))) return;
    try {
      await api.deleteDocument(id);
      onBack();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  return (
    <>
      <button className="backlink mono" onClick={onBack}>
        {t('← DOCUMENTS')}
      </button>
      <div className="page__head page__head--split">
        <div>
          <button className="page__eyebrow mono linklike" onClick={() => onOpenMatter(doc.matter_id)}>
            {doc.matter_key} ↗
          </button>
          <h1 className="page__title">{doc.title}</h1>
          <p className="page__desc">
            {tn(versions.length, 'Current version v{current} · {n} version · created by {name}', 'Current version v{current} · {n} versions · created by {name}', { current, name: doc.created_by_name })}
          </p>
        </div>
        <div className="head__actions">
          <a className="btn btn--primary" href={downloadUrl(id)}>
            {t('DOWNLOAD CURRENT ↓')}
          </a>
          {canOwn && (
            <button className="btn btn--danger" onClick={() => void del()}>
              {t('DELETE')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      <div className="detail">
        <div className="detail__col">
          <h2 className="detail__heading mono">{t('VERSION HISTORY')}</h2>
          <div className="table-wrap">
            <table className="table table--tight">
              <thead>
                <tr>
                  <th className="table__num">{t('Ver')}</th>
                  <th>{t('Uploaded')}</th>
                  <th>{t('By')}</th>
                  <th className="table__num">{t('Size')}</th>
                  <th>{verbatim('SHA-256')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {versions
                  .slice()
                  .reverse()
                  .map((v) => (
                    <tr key={v.id}>
                      <td className="table__num">
                        v{v.version_no}
                        {v.version_no === current && <span className="tag mono tag--current">{t('current')}</span>}
                      </td>
                      <td className="mono">{formatDateTime(v.uploaded_at)}</td>
                      <td>{v.uploaded_by_name}</td>
                      <td className="table__num">{formatBytes(v.size_bytes)}</td>
                      <td className="mono sha" title={v.sha256}>
                        {v.sha256.slice(0, 8)}…
                      </td>
                      <td className="table__actions">
                        <button className={`rowbtn ${v.version_no === previewed.version_no ? 'is-on' : ''}`} onClick={() => setShown(v.version_no)} title={t('Preview')}>
                          {t('VIEW')}
                        </button>
                        <a className="rowbtn" href={downloadUrl(id, v.version_no)} title={t('Download')}>
                          ↓
                        </a>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>

          {canEdit && <VersionUpload documentId={id} title={doc.title} onDone={() => void load()} />}

          <h2 className="detail__heading mono">{t('PREVIEW · V{version_no}', { version_no: previewed.version_no })}</h2>
          <VersionPreview documentId={id} version={previewed} title={doc.title} />

          <h2 className="detail__heading mono">{t('TAGS')}</h2>
          <TagEditor documentId={id} tags={doc.tags} canEdit={canEdit} onChange={() => void load()} />
        </div>

        <div className="detail__col">
          <h2 className="detail__heading mono">{t('RETENTION')}</h2>
          <RetentionPanel documentId={id} retention={data.retention} canOwn={canOwn} onChange={() => void load()} />

          {data.shares !== null && (
            <>
              <h2 className="detail__heading mono">{t('SHARE LINKS')}</h2>
              <SharesPanel documentId={id} data={data} onChange={() => void load()} />
            </>
          )}

          {data.events.length > 0 && (
            <>
              <h2 className="detail__heading mono">{t('DECISIONS')}</h2>
              <ul className="timeline">
                {data.events.map((e, i) => (
                  <li key={i} className="timeline__step">
                    <span className="timeline__dot" />
                    <div>
                      <div className="timeline__status">{EVENT_LABEL[e.kind]}</div>
                      <div className="timeline__at mono">
                        {formatDateTime(e.at)} · {e.actor_name}
                      </div>
                      <div className="timeline__note">{eventText(e)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h2 className="detail__heading mono">{t('ACTIVITY')}</h2>
          <ul className="timeline">
            {activity.map((a, i) => (
              <li key={i} className={`timeline__step ${i === 0 ? 'is-current' : ''}`}>
                <span className="timeline__dot" />
                <div>
                  <div className="timeline__status">{a.kind === 'document_created' ? t('CREATED') : t('VERSION {version_no}', { version_no: a.version_no })}</div>
                  <div className="timeline__at mono">
                    {formatDateTime(a.at)} · {a.actor_name}
                  </div>
                  <div className="timeline__note">{said(a.detail)}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}

function VersionUpload({ documentId, title, onDone }: { documentId: number; title: string; onDone: () => void }) {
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
      await api.uploadVersion(documentId, file, title);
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
          <span className="field__label mono">{t('UPLOAD NEW VERSION')}</span>
          <input className="field__input field__input--file" type="file" ref={fileRef} />
        </label>
        <button className="btn btn--primary" type="submit" disabled={busy}>
          {busy ? t('UPLOADING…') : t('ADD VERSION')}
        </button>
      </div>
      {error && <div className="login__error mono" role="alert">{error}</div>}
    </form>
  );
}

function TagEditor({
  documentId,
  tags,
  canEdit,
  onChange,
}: {
  documentId: number;
  tags: string[];
  canEdit: boolean;
  onChange: () => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!value.trim()) return;
    setError('');
    try {
      await api.addTag(documentId, value.trim().toLowerCase());
      setValue('');
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  async function remove(tag: string) {
    try {
      await api.removeTag(documentId, tag);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  return (
    <div className="tagbox">
      <div className="tagbox__tags">
        {tags.length === 0 && <span className="detail__none mono">{t('NO TAGS')}</span>}
        {tags.map((name) => (
          <span key={name} className="tag mono">
            {name}
            {canEdit && (
              <button className="tag__x" aria-label={t('Remove the tag {name}', { name })} onClick={() => void remove(name)}>
                ×
              </button>
            )}
          </span>
        ))}
      </div>
      {canEdit && (
        <form className="tagbox__add" onSubmit={(e) => void add(e)}>
          <input aria-label={t('Add tag')} className="field__input" value={value} onChange={(e) => setValue(e.target.value)} placeholder={t('add tag')} />
          <button className="btn btn--primary" type="submit">
            {t('ADD')}
          </button>
        </form>
      )}
      {error && <div className="login__error mono" role="alert">{error}</div>}
    </div>
  );
}

const EVENT_LABEL: Record<DetailData['events'][number]['kind'], string> = {
  retention_set: t('RETENTION SET'),
  hold_set: t('LEGAL HOLD'),
  hold_released: t('HOLD RELEASED'),
  share_created: t('LINK CREATED'),
  share_revoked: t('LINK REVOKED'),
};

function VersionPreview({ documentId, version, title }: { documentId: number; version: DocumentVersion; title: string }) {
  const loadText = useCallback(() => api.versionText(documentId, version.version_no), [documentId, version.version_no]);
  return <Preview kind={version.preview} inlineUrl={previewUrl(documentId, version.version_no)} loadText={loadText} title={title} />;
}

function RetentionPanel({ documentId, retention, canOwn, onChange }: { documentId: number; retention: RetentionInfo; canOwn: boolean; onChange: () => void }) {
  const [classes, setClasses] = useState<RetentionClass[]>([]);
  const [editing, setEditing] = useState(false);
  const [classId, setClassId] = useState<string>(retention.class_id ? String(retention.class_id) : '');
  const [date, setDate] = useState(retention.document_date_set ? retention.document_date : '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (canOwn) void api.retentionClasses().then((r) => setClasses(r.classes)).catch(() => setClasses([]));
  }, [canOwn]);

  async function run(action: () => Promise<unknown>) {
    setError('');
    try {
      await action();
      setEditing(false);
      setReason('');
      onChange();
    } catch (err) {
      setError(errorText(err, t('Failed')));
    }
  }

  return (
    <div className="card">
      <dl className="proplist">
        <dt>{t('Class')}</dt>
        <dd>{retention.class_name ? t('{class_name} · {years} years', { class_name: retention.class_name, years: retention.years }) : t('None — never due for disposal')}</dd>
        {retention.basis && (
          <>
            <dt>{t('Legal basis')}</dt>
            <dd>{retention.basis}</dd>
          </>
        )}
        <dt>{t('Document date')}</dt>
        <dd>
          {formatDate(retention.document_date)}
          {!retention.document_date_set && <span className="detail__hint"> {t('(upload date)')}</span>}
        </dd>
        {retention.retention_end && (
          <>
            <dt>{t('Keep until')}</dt>
            <dd>
              {formatDate(retention.retention_end)}
              {retention.due && <span className="tag mono tag--due">{t('due for disposal')}</span>}
            </dd>
          </>
        )}
        <dt>{t('Legal hold')}</dt>
        <dd>{retention.legal_hold ? `${retention.legal_hold.reason} — ${retention.legal_hold.by_name}, ${formatDate(retention.legal_hold.at)}` : t('None')}</dd>
      </dl>
      {canOwn && !editing && (
        <div className="stack">
          <button className="btn btn--ghost" onClick={() => setEditing(true)}>
            {t('CHANGE RETENTION')}
          </button>
          {retention.legal_hold ? (
            <button className="btn btn--ghost" onClick={() => void run(() => api.releaseLegalHold(documentId))}>
              {t('RELEASE HOLD')}
            </button>
          ) : (
            <form className="formrow holdform" onSubmit={(e) => (e.preventDefault(), void run(() => api.setLegalHold(documentId, reason)))}>
              <input aria-label={t('Reason for a legal hold')} className="field__input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('reason for a legal hold')} />
              <button className="btn btn--ghost" type="submit" disabled={!reason.trim()}>
                {t('HOLD')}
              </button>
            </form>
          )}
        </div>
      )}
      {canOwn && editing && (
        <form className="formrow" onSubmit={(e) => (e.preventDefault(), void run(() => api.setRetention(documentId, { retention_class_id: classId ? Number(classId) : null, document_date: date || null })))}>
          <label className="field field--grow">
            <span className="field__label mono">{t('CLASS')}</span>
            <select className="field__input" value={classId} onChange={(e) => setClassId(e.target.value)}>
              <option value="">{t('No class')}</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {t('{name} · {years} years', { name: c.name, years: c.years })}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label mono">{t('DOCUMENT DATE')}</span>
            <input className="field__input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <button className="btn btn--primary" type="submit">
            {t('SAVE')}
          </button>
          <button className="btn btn--ghost" type="button" onClick={() => setEditing(false)}>
            {t('CANCEL')}
          </button>
        </form>
      )}
      {error && <div className="login__error mono" role="alert">{error}</div>}
    </div>
  );
}

const STATUS_LABEL: Record<ShareLink['status'], string> = { active: t('active'), expired: t('expired'), revoked: t('revoked'), used_up: t('used up') };

function SharesPanel({ documentId, data, onChange }: { documentId: number; data: DetailData; onChange: () => void }) {
  const [version, setVersion] = useState('');
  const [days, setDays] = useState('');
  const [password, setPassword] = useState('');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [note, setNote] = useState('');
  const [created, setCreated] = useState('');
  const [error, setError] = useState('');

  async function create(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const res = await api.createShare(documentId, {
        version_no: version ? Number(version) : null,
        days: days ? Number(days) : undefined,
        password: password || undefined,
        max_downloads: maxDownloads ? Number(maxDownloads) : null,
        note,
      });
      setCreated(`${window.location.origin}${res.path}`);
      setPassword('');
      setNote('');
      onChange();
    } catch (err) {
      setError(errorText(err, t('Could not create the link')));
    }
  }

  async function revoke(id: number) {
    if (!window.confirm(t('Revoke this link? It stops working at once.'))) return;
    try {
      await api.revokeShare(id);
      onChange();
    } catch (err) {
      setError(errorText(err, t('Could not revoke the link')));
    }
  }

  const shares = data.shares ?? [];
  return (
    <div className="card">
      {shares.length === 0 && <p className="detail__none mono">{t('NO LINKS')}</p>}
      {shares.length > 0 && (
        <ul className="sharelist">
          {shares.map((l) => (
            <li key={l.id} className="sharelist__item">
              <div className="sharelist__main">
                <span>
                  {[
                    `#${l.id}`,
                    l.version_no === null ? t('current version') : `v${l.version_no}`,
                    t('until {date}', { date: formatDate(l.expires_at) }),
                    l.max_downloads === null ? tn(l.downloads, '{n} download', '{n} downloads') : t('{n} of {max} downloads', { n: l.downloads, max: l.max_downloads }),
                    l.has_password && t('password'),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span className={`tag mono tag--${l.status}`}>{STATUS_LABEL[l.status]}</span>
                {l.can_revoke && (
                  <button className="rowbtn" onClick={() => void revoke(l.id)}>
                    {t('REVOKE')}
                  </button>
                )}
              </div>
              <div className="detail__hint">
                {l.created_by_name}, {formatDate(l.created_at)}
                {l.note && ` — ${l.note}`}
                {l.last_used_at && ` · ${t('last used {at}', { at: formatDateTime(l.last_used_at) })}`}
                {l.revoked_by_name && ` · ${t('revoked by {name}', { name: l.revoked_by_name })}`}
              </div>
            </li>
          ))}
        </ul>
      )}
      {created && (
        <div className="sharebox">
          <span className="field__label mono">{t('NEW LINK — SHOWN ONCE, ONLY ITS HASH IS STORED')}</span>
          <div className="formrow">
            <input aria-label={t('New link')} className="field__input mono" readOnly value={created} onFocus={(e) => e.target.select()} />
            <button className="btn btn--ghost" onClick={() => void navigator.clipboard?.writeText(created)}>
              {t('COPY')}
            </button>
          </div>
        </div>
      )}
      {data.can_share ? (
        <form className="shareform" onSubmit={(e) => void create(e)}>
          <label className="field">
            <span className="field__label mono">{t('VERSION')}</span>
            <select className="field__input" value={version} onChange={(e) => setVersion(e.target.value)}>
              <option value="">{t('Always the current')}</option>
              {data.versions
                .slice()
                .reverse()
                .map((v) => (
                  <option key={v.version_no} value={v.version_no}>
                    {t('Only v{version_no}', { version_no: v.version_no })}
                  </option>
                ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label mono">{t('DAYS')}</span>
            <input className="field__input" type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} placeholder={t('default')} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('PASSWORD')}</span>
            <input className="field__input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('optional')} autoComplete="new-password" />
          </label>
          <label className="field">
            <span className="field__label mono">{t('MAX DOWNLOADS')}</span>
            <input className="field__input" type="number" min={1} value={maxDownloads} onChange={(e) => setMaxDownloads(e.target.value)} placeholder={t('no limit')} />
          </label>
          <label className="field field--grow">
            <span className="field__label mono">{t('FOR')}</span>
            <input className="field__input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('e.g. tax adviser')} />
          </label>
          <button className="btn btn--primary" type="submit">
            {t('CREATE LINK')}
          </button>
        </form>
      ) : (
        <p className="detail__hint">
          {data.share_policy === 'off' ? t('Share links are switched off by the administrator.') : t('Only owners of this matter may create share links.')}
        </p>
      )}
      {error && <div className="login__error mono" role="alert">{error}</div>}
    </div>
  );
}
