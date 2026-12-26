import { useCallback, useEffect, useState } from 'react';
import type { ModuleSettings, SharePolicy } from '../../shared/types';
import { api, ApiError, errorText } from '../api';
import { formatDateTime } from '../format';
import { t, tn, verbatim } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

const POLICIES: { value: SharePolicy; label: string }[] = [
  { value: 'editor', label: t('Editors and owners of the matter') },
  { value: 'owner', label: t('Owners of the matter only') },
  { value: 'off', label: t('Nobody — share links switched off') },
];

/** Module settings for administrators: share links, and re-reading the files. */
export function SettingsView({ onAuthLost }: Props) {
  const [settings, setSettings] = useState<ModuleSettings | null>(null);
  const [draft, setDraft] = useState<ModuleSettings | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const s = await api.settings();
      setSettings(s);
      setDraft(s);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(errorText(err, t('Failed to load')));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!draft) return;
    setError('');
    setMessage('');
    try {
      const s = await api.saveSettings({
        share_links: draft.share_links,
        share_default_days: draft.share_default_days,
        share_max_days: draft.share_max_days,
        share_require_password: draft.share_require_password,
      });
      setSettings(s);
      setDraft(s);
      setMessage(t('Saved.'));
    } catch (err) {
      setError(errorText(err, t('Save failed')));
    }
  }

  async function reindex() {
    setError('');
    setMessage(t('Reading every file again…'));
    try {
      const r = await api.reindex();
      setMessage(
        [
          tn(r.read, 'Read {n} version.', 'Read {n} versions.'),
          r.missing > 0 && tn(r.missing, '{n} file missing.', '{n} files missing.'),
          r.damaged.length > 0 && t('NOT what was uploaded any more — restore from a backup, or upload the original again: {documents}.', { documents: r.damaged.join(', ') }),
        ]
          .filter(Boolean)
          .join(' '),
      );
    } catch (err) {
      setMessage('');
      setError(errorText(err, t('Re-index failed')));
    }
  }

  if (!draft || !settings) return <div className="boot mono">{t('LOADING…')}</div>;
  const set = (patch: Partial<ModuleSettings>) => setDraft({ ...draft, ...patch });

  return (
    <>
      <div className="page__head">
        <div className="page__eyebrow mono">{verbatim('MOD-09')} · {t('ADMINISTRATION')}</div>
        <h1 className="page__title">{t('Settings')}</h1>
        <p className="page__desc">
          {t('Share links let someone without an account fetch one document. Switching them off stops every existing link at once.')}
        </p>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      <h2 className="detail__heading mono">{t('SHARE LINKS')}</h2>
      <div className="card card--form">
        <label className="field">
          <span className="field__label mono">{t('WHO MAY CREATE THEM')}</span>
          <select className="field__input" value={draft.share_links} onChange={(e) => set({ share_links: e.target.value as SharePolicy })}>
            {POLICIES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <div className="formrow">
          <label className="field">
            <span className="field__label mono">{t('DEFAULT LIFETIME (DAYS)')}</span>
            <input className="field__input" type="number" min={1} max={365} value={draft.share_default_days} onChange={(e) => set({ share_default_days: Number(e.target.value) })} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('LONGEST ALLOWED (DAYS)')}</span>
            <input className="field__input" type="number" min={1} max={365} value={draft.share_max_days} onChange={(e) => set({ share_max_days: Number(e.target.value) })} />
          </label>
        </div>
        <label className="checkrow">
          <input type="checkbox" checked={draft.share_require_password} onChange={(e) => set({ share_require_password: e.target.checked })} />
          {t('Every link needs a password')}
        </label>
        <div className="formrow">
          <button className="btn btn--primary" onClick={() => void save()}>
            {t('SAVE')}
          </button>
          <span className="detail__hint">
            {settings.updated_by_name ? t('Last changed by {updated_by_name}, {updated_at}', { updated_by_name: settings.updated_by_name, updated_at: formatDateTime(settings.updated_at ?? '') }) : t('Defaults — never changed')}
          </span>
        </div>
      </div>

      <h2 className="detail__heading mono">{t('SEARCH INDEX')}</h2>
      <div className="card">
        <p className="detail__hint">
          {t('Text is read out of every upload. Read all files again after an update that improved the readers, or to repair the index.')}
        </p>
        <button className="btn btn--ghost" onClick={() => void reindex()}>
          {t('RE-INDEX ALL FILES')}
        </button>
      </div>
      {message && <p className="detail__hint">{message}</p>}
    </>
  );
}
