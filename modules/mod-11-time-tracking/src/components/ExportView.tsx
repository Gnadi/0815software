import { useEffect, useState } from 'react';
import type { ExportProfileInfo } from '../../shared/types';
import { api, ApiError, exportCsvUrl } from '../api';
import { addDays, weekStartOf, todayIso } from '../format';
import { said, t, tx } from '../i18n';

/** What a row of the file is: shown beside the profile and explained below. */
const SCOPE_LABEL: Record<string, string> = { employee: t('employee'), project: t('project'), entry: t('entry') };

interface Props {
  onAuthLost: () => void;
}

export function ExportView({ onAuthLost }: Props) {
  const [profiles, setProfiles] = useState<ExportProfileInfo[]>([]);
  const [from, setFrom] = useState<string>(() => addDays(weekStartOf(todayIso()), -21));
  const [to, setTo] = useState<string>(() => addDays(weekStartOf(todayIso()), 6));
  const [error, setError] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const { profiles: list } = await api.exportProfiles();
        setProfiles(list);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      }
    })();
  }, [onAuthLost]);

  const rangeValid = from <= to;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.06 · EXPORT')}</div>
          <h1 className="resource__title">{t('Export')}</h1>
          <p className="resource__desc">
            {t('Export a date range through a declarative CSV profile — to payroll or to billing. Profiles are server config (server/export-profiles.ts); adding a format is one config entry, zero code. Money is derived from exact minutes, so payroll\'s rounded hours never affect billing amounts.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <label className="field__label mono">{t('FROM')}</label>
        <input aria-label={t('From')} className="field__input toolbar__filter" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <label className="field__label mono">{t('TO{#date}')}</label>
        <input aria-label={t('To')} className="field__input toolbar__filter" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        {!rangeValid && <span className="resource__error mono" role="alert">{t('FROM must be on or before TO')}</span>}
      </div>

      <div className="profiles">
        {profiles.map((profile) => (
          <div key={profile.name} className="profile">
            <div className="profile__name mono">
              {profile.name}{' '}
              <span className="table__id">
                {t('· scope “{scope}” · delimiter “{delimiter}”', { scope: SCOPE_LABEL[profile.scope] ?? profile.scope, delimiter: profile.delimiter })}
              </span>
            </div>
            <div className="profile__desc">{said(profile.description)}</div>
            <div className="profile__cols mono">{profile.columns.map((c) => c.header).join(' · ')}</div>
            {rangeValid ? (
              <a className="btn btn--primary" href={exportCsvUrl(profile.name, from, to)}>
                {t('DOWNLOAD CSV ↓')}
              </a>
            ) : (
              <button className="btn btn--primary" disabled>
                {t('DOWNLOAD CSV ↓')}
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="section-title mono">{t('SCOPE = ROW GRANULARITY')}</div>
      <p className="resource__desc">
        {tx('{employee} — one row per person (payroll hours). {project} — one row per project/client (billing amounts). {entry} — one row per time entry (full audit detail). The export covers every entry whose date falls in the range, regardless of approval status; approval is a separate control (see Timesheets).', {
          employee: <span className="mono">{SCOPE_LABEL.employee}</span>,
          project: <span className="mono">{SCOPE_LABEL.project}</span>,
          entry: <span className="mono">{SCOPE_LABEL.entry}</span>,
        })}
      </p>
    </div>
  );
}
