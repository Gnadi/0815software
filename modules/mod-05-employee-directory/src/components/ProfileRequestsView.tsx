import { useCallback, useState } from 'react';
import type { ProfileRequest } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, REQUEST_STATUS } from '../format';
import { FIELD_LABEL } from './MyProfileView';
import { Pager, usePagedList, type PageRequest } from '../paging';
import { t } from '../i18n';

/**
 * HR's queue: name and address changes people asked for (server/profile.ts).
 * Approving applies the value to the record; a rejection says why. Nobody
 * decides their own — the server refuses it, and the button is not offered.
 */
export function ProfileRequestsView({ ownEmployeeId, onOpen, onAuthLost }: { ownEmployeeId: number | null; onOpen: (id: number) => void; onAuthLost: () => void }) {
  const [showAll, setShowAll] = useState(false);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.profileRequests(showAll ? undefined : 'pending', page, signal);
      return { items: data.requests, total: data.total };
    },
    [showAll],
  );
  const { items: requests, total, offset, setOffset, reload: load } = usePagedList<ProfileRequest>(fetchPage, String(showAll), handle);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await load();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ EMP.06 · CHANGE REQUESTS')}</div>
          <h1 className="resource__title">{t('Change requests')}</h1>
          <p className="resource__desc">{t('Names and private addresses people asked to change. Approving writes the new value into the record.')}</p>
        </div>
      </div>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <label className="mono table__id">
        <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> {t('SHOW DECIDED ONES TOO')}
      </label>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('ASKED')}</th>
              <th className="mono">{t('WHO')}</th>
              <th className="mono">{t('WHAT')}</th>
              <th className="mono">{t('NOW')}</th>
              <th className="mono">{t('NEW')}</th>
              <th className="mono">{t('STATUS')}</th>
            </tr>
          </thead>
          <tbody>
            {requests?.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NOTHING WAITING')}
                </td>
              </tr>
            )}
            {requests?.map((r) => (
              <tr key={r.id}>
                <td className="mono table__id">{fmtDate(r.requested_at)}</td>
                <td>
                  <button className="linklike" onClick={() => onOpen(r.employee_id)}>
                    {r.employee_name}
                  </button>
                  {r.reason && <div className="mono table__id">{r.reason}</div>}
                </td>
                <td>{FIELD_LABEL[r.field]}</td>
                <td style={{ whiteSpace: 'pre-line' }}>{r.current ?? '—'}</td>
                <td style={{ whiteSpace: 'pre-line' }}>{r.proposed}</td>
                <td className="table__text">
                  {r.status !== 'pending' ? (
                    <span className="mono">
                      {REQUEST_STATUS[r.status]}
                      {r.decided_by && ` · ${r.decided_by}`}
                      {r.decision_note && ` · ${r.decision_note}`}
                    </span>
                  ) : r.employee_id === ownEmployeeId ? (
                    <span className="mono table__id">{t('YOUR OWN — ANOTHER PERSON DECIDES')}</span>
                  ) : (
                    <div className="table__rowactions">
                      <button className="rowbtn mono" disabled={busy} onClick={() => void run(() => api.approveChange(r.id))}>
                        {t('APPROVE')}
                      </button>
                      <input aria-label={t('Reason for refusing')} className="field__input" placeholder={t('Why not?')} value={notes[r.id] ?? ''} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
                      <button className="rowbtn rowbtn--danger mono" disabled={busy || !(notes[r.id] ?? '').trim()} onClick={() => void run(() => api.rejectChange(r.id, notes[r.id]!.trim()))}>
                        {t('REJECT')}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={total} onChange={setOffset} />
    </div>
  );
}
