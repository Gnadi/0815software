import { useState, type FormEvent } from 'react';
import type { EmployeeDetail, LastDayReport } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate } from '../format';
import { fmtDateTime } from '../when';
import { Modal } from './Modal';
import { t } from '../i18n';

/** Asks for the last working day — to offboard somebody, or to correct the day (server/leaving.ts). */
export function LastDayModal({ employee, onClose, onSaved, onAuthLost }: { employee: EmployeeDetail; onClose: () => void; onSaved: () => void; onAuthLost: () => void }) {
  const correcting = employee.last_day !== null;
  const [day, setDay] = useState(employee.last_day ?? employee.today);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await (correcting ? api.correctLastDay(employee.id, day) : api.offboard(employee.id, day));
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else if (err instanceof ApiError && err.details.length > 0) setError(err.details.map((d) => d.message).join(' · '));
      else setError(err instanceof Error ? err.message : t('Save failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose}>
      <form className="modal__card" onSubmit={(e) => void submit(e)}>
        <div className="modal__eyebrow mono">{t('EMPLOYEE #{id}', { id: employee.id })}</div>
        <h2 className="modal__title">
          {correcting ? t('Change the last day of') : t('Offboard')} {employee.name}
        </h2>
        {error && <div className="modal__error mono" role="alert">{error}</div>}
        <div className="modal__fields">
          <label className="field">
            <span className="field__label mono">
              {t('LAST WORKING DAY')} <span className="field__req">*</span>
            </span>
            <input className="field__input" type="date" required value={day} onChange={(e) => setDay(e.target.value)} autoFocus />
          </label>
        </div>
        <p className="modal__note">
          They stay active up to and including this day and leave the org chart the day after. The record is kept.
          {employee.leaving?.tells_time_tracking && ' Time tracking is told the day.'}
        </p>
        {employee.direct_reports > 0 && (
          <p className="modal__note">
            {employee.direct_reports === 1 ? 'One person still reports' : `${employee.direct_reports} people still report`} to them: name another manager before that day. For today or a day in the past, do it first.
          </p>
        )}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('CANCEL')}
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || day === ''}>
            {busy ? t('SAVING…') : correcting ? t('SAVE') : t('OFFBOARD')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** What MOD-11 knows, in a sentence. */
function reportText(report: LastDayReport | null, employee: EmployeeDetail): string {
  const day = fmtDate(employee.last_day);
  switch (report?.state) {
    case undefined:
      return 'Not told yet.';
    case 'told':
      return employee.last_day === null ? 'Told that they stay.' : `Told: ${day}.`;
    case 'waiting':
      return `Waits — tried again every few minutes.${report!.problem ? ` ${report!.problem}` : ''}`;
    case 'unknown':
      return `Nobody there carries ${employee.email}, so nothing was set.`;
    case 'refused':
      if (report!.booked === null) return `Refused: ${report!.problem}`;
      return `Refused: ${report!.booked === 'hours' ? 'hours are booked' : 'leave is entered'} after ${day}, the last on ${fmtDate(report!.booked_last)}. Correct that in time tracking, or change the day here; it is asked again by itself.`;
  }
}

/** HR only: what became of the last day — in time tracking, and who entered which. */
export function LastDayPanel({ employee, busy, onTell }: { employee: EmployeeDetail; busy: boolean; onTell: () => void }) {
  const { leaving } = employee;
  if (!leaving || leaving.history.length === 0) return null;
  const erased = employee.email.endsWith('@erased.invalid');
  const report = leaving.time_tracking;
  return (
    <>
      <div className="section-title mono">{t('LAST WORKING DAY · HR ONLY')}</div>
      {leaving.tells_time_tracking && !erased && (
        <div className="lastday">
          <span className={`badge ${report?.state === 'refused' ? 'badge--warn' : ''} mono`}>{t('TIME TRACKING')}</span>
          <span className="lastday__text" role="status">{reportText(report, employee)}</span>
          {report?.state !== 'told' && (
            <button className="rowbtn mono" disabled={busy} onClick={onTell}>
              {busy ? t('ASKING…') : report ? t('TRY AGAIN') : t('TELL IT')}
            </button>
          )}
        </div>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('WHEN')}</th>
              <th className="mono">{t('CHANGE')}</th>
              <th className="mono">{t('BY')}</th>
            </tr>
          </thead>
          <tbody>
            {leaving.history.map((e) => (
              <tr key={e.id}>
                <td className="mono table__id">{fmtDateTime(e.at)}</td>
                <td>
                  {e.last_day === null
                    ? t('Stays — was to leave on {previous}', { previous: fmtDate(e.previous) })
                    : e.previous === null
                      ? t('Last day {last_day}', { last_day: fmtDate(e.last_day) })
                      : t('Last day {last_day}, was {previous}', { last_day: fmtDate(e.last_day), previous: fmtDate(e.previous) })}
                </td>
                <td className="mono table__id">{e.actor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
