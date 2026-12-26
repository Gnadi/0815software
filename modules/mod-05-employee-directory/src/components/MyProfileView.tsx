import { useCallback, useEffect, useState } from 'react';
import type { OwnProfile, ProfileChange, ProfileRequest } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, REQUEST_STATUS } from '../format';
import { fmtDateTime } from '../when';
import { t } from '../i18n';

/**
 * My profile (server/profile.ts): the signed-in person's own record. Phone and
 * emergency contact are changed here directly; the name and the private
 * address go to HR as a request. What is private is shown to the person and
 * HR only — never in the directory.
 */

export const FIELD_LABEL: Record<ProfileChange['field'], string> = {
  phone: t('Work phone'),
  private_phone: t('Private phone'),
  emergency_name: t('Emergency contact'),
  emergency_relation: t('Emergency contact relation'),
  emergency_phone: t('Emergency contact phone'),
  name: t('Name'),
  address: t('Private address'),
  private_data: t('All private data'),
  person: t('The person'),
};
export const VIA_LABEL: Record<ProfileChange['via'], string> = { self: t('by themselves'), request: t('request approved'), hr: t('by HR'), erased: t('erased') };

export function MyProfileView({ onAuthLost }: { onAuthLost: () => void }) {
  const [p, setP] = useState<OwnProfile | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [requestField, setRequestField] = useState<'name' | 'address'>('address');
  const [requestValue, setRequestValue] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [noRecord, setNoRecord] = useState(false);
  const [busy, setBusy] = useState(false);

  const show = (profile: OwnProfile) => {
    setP(profile);
    setForm({
      phone: profile.employee.phone ?? '',
      private_phone: profile.private.private_phone ?? '',
      emergency_name: profile.private.emergency_name ?? '',
      emergency_relation: profile.private.emergency_relation ?? '',
      emergency_phone: profile.private.emergency_phone ?? '',
    });
  };

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      show(await api.myProfile());
    } catch (err) {
      // By its status: the text comes in the reader's language.
      if (err instanceof ApiError && err.status === 404) setNoRecord(true);
      else handle(err);
    }
  }, [handle]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setNotice(await action());
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  if (noRecord) return <div className="resource__error mono" role="alert">{t('NO EMPLOYEE RECORD CARRIES YOUR LOGIN — ASK HR TO ADD YOUR EMAIL TO ONE')}</div>;
  if (!p) return error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>;

  const offboarded = p.employee.status !== 'active';
  const pending = (field: 'name' | 'address') => p.requests.find((r) => r.field === field && r.status === 'pending');
  const input = (key: string, label: string, placeholder = '') => (
    <label className="field">
      <span className="field__label mono">{label}</span>
      <input className="field__input" value={form[key] ?? ''} placeholder={placeholder} disabled={offboarded} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </label>
  );

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ EMP.05 · MY PROFILE')}</div>
          <h1 className="resource__title">{p.employee.name}</h1>
          <p className="resource__desc">
            {t('{job_title} · {department_name}. Keep your phone and emergency contact current here; a new name or address goes to HR.', { job_title: p.employee.job_title, department_name: p.employee.department_name })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {notice && <div className="mono table__id">{notice}</div>}
      {offboarded && <div className="resource__error mono" role="alert">{t('OFFBOARDED — THIS RECORD IS READ-ONLY')}</div>}

      <div className="section-title mono">{t('IN THE DIRECTORY')}</div>
      <div className="editor__meta">{input('phone', t('WORK PHONE'), '+43 1 234 567')}</div>

      <div className="section-title mono">{t('PRIVATE · SEEN BY YOU AND HR ONLY')}</div>
      <div className="editor__meta">
        {input('private_phone', t('PRIVATE PHONE'))}
        {input('emergency_name', t('EMERGENCY CONTACT'))}
        {input('emergency_relation', t('RELATION'), t('Partner, parent …'))}
        {input('emergency_phone', t('EMERGENCY PHONE'))}
      </div>
      <div className="editbar">
        <button
          className="btn btn--primary"
          disabled={busy || offboarded}
          onClick={() =>
            void run(async () => {
              show(await api.updateMyProfile(Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim() === '' ? null : v]))));
              return t('Saved.');
            })
          }
        >
          {t('SAVE →')}
        </button>
      </div>

      <div className="section-title mono">{t('NAME AND ADDRESS · CHANGED BY HR ON YOUR REQUEST')}</div>
      <div className="card-grid">
        <div className="stat">
          <div className="stat__label mono">{t('NAME')}</div>
          <div className="stat__text">{p.employee.name}</div>
          {pending('name') && <div className="mono table__id">{t('REQUESTED: {proposed}', { proposed: pending('name')!.proposed })}</div>}
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('PRIVATE ADDRESS')}</div>
          <div className="stat__text" style={{ whiteSpace: 'pre-line' }}>{p.private.address ?? '—'}</div>
          {pending('address') && <div className="mono table__id">{t('REQUESTED: {proposed}', { proposed: pending('address')!.proposed })}</div>}
        </div>
      </div>
      {!offboarded && (
        <div className="editbar">
          <select aria-label={t('What to change')} className="field__input" value={requestField} onChange={(e) => setRequestField(e.target.value as 'name' | 'address')}>
            <option value="address">{t('New private address')}</option>
            <option value="name">{t('New name')}</option>
          </select>
          {requestField === 'address' ? (
            <textarea aria-label={t('New private address')} className="field__input" rows={2} placeholder={t('Street and number\nPostcode and town')} value={requestValue} onChange={(e) => setRequestValue(e.target.value)} />
          ) : (
            <input aria-label={t('New name')} className="field__input" placeholder={t('Name as it should read')} value={requestValue} onChange={(e) => setRequestValue(e.target.value)} />
          )}
          <input aria-label={t('Reason (optional)')} className="field__input" placeholder={t('Reason (optional), e.g. moved, married')} value={reason} onChange={(e) => setReason(e.target.value)} />
          <button
            className="btn"
            disabled={busy || requestValue.trim() === '' || Boolean(pending(requestField))}
            title={pending(requestField) ? t('A request for this is already waiting for HR') : undefined}
            onClick={() =>
              void run(async () => {
                await api.requestChange({ field: requestField, value: requestValue.trim(), reason: reason.trim() || undefined });
                setRequestValue('');
                setReason('');
                await load();
                return t('Sent to HR.');
              })
            }
          >
            {t('SEND TO HR →')}
          </button>
        </div>
      )}

      <RequestTable
        requests={p.requests}
        onWithdraw={(r) =>
          void run(async () => {
            await api.withdrawChange(r.id);
            await load();
            return t('Withdrawn.');
          })
        }
      />

      <div className="section-title mono">{t('HISTORY · WHO CHANGED WHAT, NEVER THE VALUES')}</div>
      <ChangeList changes={p.changes} />
    </div>
  );
}

function RequestTable({ requests, onWithdraw }: { requests: ProfileRequest[]; onWithdraw: (r: ProfileRequest) => void }) {
  if (requests.length === 0) return null;
  return (
    <div className="table-wrap">
      <table className="table">
        <tbody>
          {requests.map((r) => (
            <tr key={r.id}>
              <td className="mono table__id">{fmtDate(r.requested_at)}</td>
              <td>{FIELD_LABEL[r.field]}</td>
              <td style={{ whiteSpace: 'pre-line' }}>{r.proposed}</td>
              <td className="mono">
                {REQUEST_STATUS[r.status]}
                {r.decision_note && ` · ${r.decision_note}`}
              </td>
              <td>
                {r.status === 'pending' && (
                  <button className="rowbtn mono" onClick={() => onWithdraw(r)}>
                    {t('WITHDRAW')}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ChangeList({ changes }: { changes: ProfileChange[] }) {
  if (changes.length === 0) return <p className="resource__desc">{t('No changes yet.')}</p>;
  return (
    <div className="table-wrap">
      <table className="table">
        <tbody>
          {changes.map((c) => (
            <tr key={c.id}>
              <td className="mono table__id">{fmtDateTime(c.at)}</td>
              <td>{FIELD_LABEL[c.field]}</td>
              <td className="mono">{VIA_LABEL[c.via]}</td>
              <td className="mono table__id">{c.actor}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
