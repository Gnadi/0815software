import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, BusinessWindow, SlaPolicy, SlaPolicyVersion } from '../../shared/types';
import { api, ApiError } from '../api';
import { useCan } from '../access';
import { fmtDateTime, fmtMinutes, priorityLabel, statusLabel, statusWord } from '../format';
import { PriorityBadge, StatusBadge } from './Badges';
import { t, tx, verbatim } from '../i18n';

interface Props {
  config: AppConfig;
  onSaved: () => void;
  onAuthLost: () => void;
}

const DAYS = [t('MONDAY'), t('TUESDAY'), t('WEDNESDAY'), t('THURSDAY'), t('FRIDAY'), t('SATURDAY'), t('SUNDAY')];

/** "08:00-12:00, 13:00-17:00" ⇄ windows. The server checks the times. */
function windowsText(windows: BusinessWindow[]): string {
  return windows.map((w) => `${w.start}–${w.end}`).join(', ');
}
function parseWindows(text: string): BusinessWindow[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [start = '', end = ''] = part.split(/\s*[-–]\s*/);
      return { start: start.trim(), end: end.trim() };
    });
}

/**
 * The SLA policy: shown to everyone, edited by a manager. Saving creates a
 * new version; a ticket keeps the version it came in under.
 */
export function SlaPolicyView({ config, onSaved, onAuthLost }: Props) {
  const canManage = useCan('manage');
  const [versions, setVersions] = useState<SlaPolicyVersion[]>([]);
  const [current, setCurrent] = useState<SlaPolicyVersion | null>(null);
  const [draft, setDraft] = useState<SlaPolicy | null>(null);
  const [weekText, setWeekText] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const show = (v: { current: SlaPolicyVersion; versions: SlaPolicyVersion[] }) => {
    setCurrent(v.current);
    setVersions(v.versions);
    setDraft(structuredClone(v.current.policy));
    setWeekText(v.current.policy.week.map(windowsText));
  };

  const load = useCallback(async () => {
    try {
      show(await api.policy());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Could not load the policy'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.savePolicy({ ...draft, week: weekText.map(parseWindows) });
      show(saved);
      setNotice(saved.current.id === current?.id ? t('Nothing changed.') : t('Saved as version {id} — new tickets are held to it; open ones keep theirs.', { id: saved.current.id }));
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => `${d.field} ${d.message}`).join(' · ')}` : err instanceof Error ? err.message : t('Could not save'));
    } finally {
      setBusy(false);
    }
  }

  if (!draft || !current) return error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>;
  const set = (patch: Partial<SlaPolicy>) => setDraft({ ...draft, ...patch });
  const ro = !canManage || busy;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">
            {current.id === null
              ? t('§ SUP.04 · POLICY · BUILT-IN DEFAULTS')
              : t('§ SUP.04 · POLICY · VERSION {id} · {name} · {at}', { id: current.id, name: current.created_by, at: fmtDateTime(current.created_at) })}
          </div>
          <h1 className="resource__title">{t('SLA policy')}</h1>
          <p className="resource__desc">
            {tx('First response is met by the first public agent reply; resolution the first time a ticket enters {status}. Each priority counts either around the clock or in business hours — the opening windows below, in the office\'s time zone, without holidays. A leg is at risk once {minutes} minutes of its clock are left. Saving creates a new version: tickets are held to the version in force when they came in, so a change never rewrites old verdicts.', { status: <em>{statusWord('resolved')}</em>, minutes: draft.at_risk_minutes })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {notice && <div className="mono table__id">{notice}</div>}

      <div className="section-title mono">{t('TARGETS')}</div>
      <div className="table-wrap" style={{ maxWidth: 760 }}>
        <table className="table" style={{ minWidth: 0 }}>
          <thead>
            <tr>
              <th className="mono">{t('PRIORITY')}</th>
              <th className="mono">{t('FIRST RESPONSE (MIN)')}</th>
              <th className="mono">{t('RESOLUTION (MIN)')}</th>
              <th className="mono">{t('COUNTED')}</th>
            </tr>
          </thead>
          <tbody>
            {config.priorities.map((p) => {
              const target = draft.targets[p];
              const setT = (patch: Partial<typeof target>) => set({ targets: { ...draft.targets, [p]: { ...target, ...patch } } });
              return (
                <tr key={p}>
                  <td>
                    <PriorityBadge priority={p} />
                  </td>
                  <td className="mono">
                    <input aria-label={t('{priority}: first response in minutes', { priority: priorityLabel(p) })} className="field__input field__input--num" type="number" min={1} value={target.first_response_minutes} disabled={ro} onChange={(e) => setT({ first_response_minutes: Number(e.target.value) })} />{' '}
                    {fmtMinutes(target.first_response_minutes)}
                  </td>
                  <td className="mono">
                    <input aria-label={t('{priority}: resolution in minutes', { priority: priorityLabel(p) })} className="field__input field__input--num" type="number" min={1} value={target.resolution_minutes} disabled={ro} onChange={(e) => setT({ resolution_minutes: Number(e.target.value) })} />{' '}
                    {fmtMinutes(target.resolution_minutes)}
                  </td>
                  <td>
                    <div className="chooser">
                      <button className={`chooser__btn ${!target.business_hours ? 'is-active' : ''}`} disabled={ro} onClick={() => setT({ business_hours: false })}>
                        24 × 7
                      </button>
                      <button className={`chooser__btn ${target.business_hours ? 'is-active' : ''}`} disabled={ro} onClick={() => setT({ business_hours: true })}>
                        {t('BUSINESS HOURS')}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="section-title mono">{t('BUSINESS HOURS')}</div>
      <div className="policy-grid">
        <label className="field">
          <span className="field__label mono">{t('TIME ZONE')}</span>
          <input className="field__input" value={draft.timezone} disabled={ro} onChange={(e) => set({ timezone: e.target.value })} placeholder={verbatim('Europe/Vienna')} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('AT RISK WHEN (MIN) LEFT')}</span>
          <input className="field__input" type="number" min={1} value={draft.at_risk_minutes} disabled={ro} onChange={(e) => set({ at_risk_minutes: Number(e.target.value) })} />
        </label>
      </div>
      <div className="policy-week">
        {DAYS.map((day, i) => (
          <label className="field" key={day}>
            <span className="field__label mono">{day}</span>
            <input
              className="field__input"
              value={weekText[i] ?? ''}
              disabled={ro}
              placeholder={t('closed{#opening hours}')}
              onChange={(e) => setWeekText(weekText.map((day, j) => (j === i ? e.target.value : day)))}
            />
          </label>
        ))}
      </div>
      <p className="resource__desc">{t('Windows as 08:00–12:00, 13:00–17:00 — up to three a day; empty means closed.')}</p>

      <div className="section-title mono">{t('HOLIDAYS · NOT COUNTED')}</div>
      <div className="holidays">
        {draft.holidays.map((h, i) => (
          <div className="holidays__row" key={i}>
            <input aria-label={t('Holiday {n}: date', { n: i + 1 })} className="field__input" type="date" value={h.date} disabled={ro} onChange={(e) => set({ holidays: draft.holidays.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)) })} />
            <input aria-label={t('Holiday {n}: name', { n: i + 1 })} className="field__input" value={h.name} disabled={ro} placeholder={t('Name')} onChange={(e) => set({ holidays: draft.holidays.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            {canManage && (
              <button className="linklike mono" disabled={busy} onClick={() => set({ holidays: draft.holidays.filter((_, j) => j !== i) })}>
                {t('REMOVE')}
              </button>
            )}
          </div>
        ))}
        {canManage && (
          <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => set({ holidays: [...draft.holidays, { date: '', name: '' }] })}>
            {t('ADD HOLIDAY')}
          </button>
        )}
        {!canManage && draft.holidays.length === 0 && <p className="resource__desc">{t('None.')}</p>}
      </div>

      <div className="section-title mono">{t('WAITING ON THE REQUESTER')}</div>
      <label className="check">
        <input type="checkbox" checked={draft.pause_on_pending} disabled={ro} onChange={(e) => set({ pause_on_pending: e.target.checked })} />
        <span>{tx('Stop the resolution clock while a ticket is {status}. The first response is still owed.', { status: <em>{statusWord('pending')}</em> })}</span>
      </label>

      {canManage && (
        <div className="editbar">
          <button className="btn btn--primary" disabled={busy} onClick={() => void save()}>
            {t('SAVE AS NEW VERSION →')}
          </button>
          <button className="btn btn--ghost" disabled={busy} onClick={() => show({ current, versions })}>
            {t('DISCARD CHANGES')}
          </button>
        </div>
      )}

      {versions.length > 0 && (
        <>
          <div className="section-title mono">{t('VERSIONS · APPEND-ONLY')}</div>
          <div className="table-wrap" style={{ maxWidth: 760 }}>
            <table className="table" style={{ minWidth: 0 }}>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.id}>
                    <td className="mono">V{v.id}</td>
                    <td className="mono table__id">{fmtDateTime(v.created_at!)}</td>
                    <td>{v.created_by}</td>
                    <td className="mono table__id">
                      {config.priorities
                        .map((p) => {
                          const times = { priority: priorityLabel(p), first: fmtMinutes(v.policy.targets[p].first_response_minutes), resolution: fmtMinutes(v.policy.targets[p].resolution_minutes) };
                          return v.policy.targets[p].business_hours ? t('{priority} {first}/{resolution} BH', times) : verbatim(`${times.priority} ${times.first}/${times.resolution}`);
                        })
                        .join(' · ')}
                      {v.policy.pause_on_pending && ` · ${t('PAUSE ON PENDING')}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <div className="section-title mono">{t('STATUS WORKFLOW')}</div>
      <div className="table-wrap" style={{ maxWidth: 620 }}>
        <table className="table" style={{ minWidth: 0 }}>
          <thead>
            <tr>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('CAN MOVE TO')}</th>
            </tr>
          </thead>
          <tbody>
            {config.statuses.map((s) => (
              <tr key={s}>
                <td>
                  <StatusBadge status={s} />
                </td>
                <td className="mono table__id">
                  {config.transitions[s].length ? config.transitions[s].map(statusLabel).join('  ·  ') : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
