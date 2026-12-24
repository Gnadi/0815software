import { useCallback, useEffect, useState } from 'react';
import type { Employee, ScheduleCorrection, WorkSchedule } from '../../shared/types';
import { api, ApiError } from '../api';
import { Can } from '../access';
import { fmtHm, parseHours } from '../format';
import { fmtDate } from '../when';

const DAY_LETTERS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

export function fmtWorkDays(days: string): string {
  return days
    .split('')
    .map((d) => DAY_LETTERS[Number(d) - 1])
    .join(' ');
}

/** Which ISO weekdays the person works — a part-timer's leave counts only those. */
function WorkDaysPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <span className="inline-check mono" title="Days worked — leave and the daily target fall only on these">
      {DAY_LETTERS.map((label, i) => {
        const d = String(i + 1);
        return (
          <label key={d}>
            <input
              type="checkbox"
              checked={value.includes(d)}
              onChange={(e) => {
                const set = new Set(value.split('').filter(Boolean));
                if (e.target.checked) set.add(d);
                else set.delete(d);
                onChange([...set].sort().join(''));
              }}
            />
            {label}{' '}
          </label>
        );
      })}
    </span>
  );
}

/**
 * A person's working-time models, oldest first. A change of contract is a new
 * row from its date — never an edit — so last year's leave and flexitime keep
 * the price they had (server/schedules.ts). One entered wrongly is corrected or
 * taken away, with the reason; what stood there before stays listed below.
 */
export function WorkSchedulePanel({ employee, onChanged, onError }: { employee: Employee; onChanged: () => void; onError: (message: string) => void }) {
  const [rows, setRows] = useState<WorkSchedule[]>([]);
  const [corrections, setCorrections] = useState<ScheduleCorrection[]>([]);
  // The start date of the row being corrected; null: a new one is added.
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [validFrom, setValidFrom] = useState('');
  const [hours, setHours] = useState('');
  const [workDays, setWorkDays] = useState(employee.work_days);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const found = await api.schedules(employee.id);
      setRows(found.schedules);
      setCorrections(found.corrections);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load');
    }
  }, [employee.id, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  function reset() {
    setCorrecting(null);
    setValidFrom('');
    setHours('');
    setNote('');
  }

  function correct(r: WorkSchedule) {
    setCorrecting(r.valid_from);
    setValidFrom(r.valid_from);
    setHours(r.weekly_minutes === null ? '' : fmtHm(r.weekly_minutes));
    setWorkDays(r.work_days);
    setNote('');
  }

  async function saved(action: () => Promise<unknown>) {
    try {
      await action();
      reset();
      await load();
      onChanged();
    } catch (err) {
      onError(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : 'Failed to save');
    }
  }

  async function add() {
    const weekly = hours.trim() === '' ? null : parseHours(hours);
    if (hours.trim() !== '' && (weekly === null || weekly <= 0)) {
      onError('Weekly hours as e.g. 38,5 or 38:30 — or empty for no flexitime account');
      return;
    }
    await saved(() => api.addSchedule(employee.id, { valid_from: validFrom, weekly_minutes: weekly, work_days: workDays, note: note || null, correct: correcting !== null }));
  }

  return (
    <>
      <div className="section-title mono">WORKING TIME · {employee.name.toUpperCase()}</div>
      <Can level="manage">
        <div className="editbar">
          <input aria-label="Valid from" className="field__input field__input--narrow" type="date" value={validFrom} title="Valid from" disabled={correcting !== null} onChange={(e) => setValidFrom(e.target.value)} />
          <input aria-label="Hours per week — empty: no flexitime account"
            className="field__input field__input--narrow"
            placeholder="Hours/week, e.g. 38,5"
            title="Empty: no flexitime account, only the work days"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
          />
          <WorkDaysPicker value={workDays} onChange={setWorkDays} />
          <input aria-label={correcting ? 'Why it is corrected' : 'Note (optional)'} className="field__input" placeholder={correcting ? 'Why it is corrected' : 'Note (optional)'} value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn--primary" onClick={() => void add()} disabled={validFrom === '' || workDays === '' || (correcting !== null && note.trim() === '')}>
            {correcting ? 'SAVE CORRECTION' : 'ADD FROM DATE'}
          </button>
          {correcting && (
            <>
              <button
                className="btn btn--ghost"
                onClick={() => void saved(() => api.removeSchedule(employee.id, { valid_from: correcting, note }))}
                disabled={note.trim() === ''}
                title="It should not start on that date at all"
              >
                TAKE AWAY
              </button>
              <button className="btn btn--ghost" onClick={reset}>
                CANCEL
              </button>
            </>
          )}
        </div>
      </Can>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Valid from</th>
              <th>Hours/week</th>
              <th>Works</th>
              <th>Note</th>
              <th>By</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  NO SCHEDULE — MONDAY TO FRIDAY, NO FLEXITIME ACCOUNT
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="mono">{r.valid_from}</td>
                <td className="mono">{r.weekly_minutes === null ? '— (no account)' : fmtHm(r.weekly_minutes)}</td>
                <td className="mono">{fmtWorkDays(r.work_days)}</td>
                <td className="cell-note">{r.note}</td>
                <td className="table__id">{r.actor}</td>
                <td>
                  <Can level="manage">
                    <button className="rowbtn" onClick={() => correct(r)}>
                      CORRECT
                    </button>
                  </Can>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {corrections.length > 0 && (
        <details>
          <summary className="mono">CORRECTED · {corrections.length}</summary>
          <ul>
            {corrections.map((c) => (
              <li key={c.id}>
                {c.removed ? 'Taken away: ' : 'Until corrected: '}
                {c.valid_from} · {c.weekly_minutes === null ? 'no account' : fmtHm(c.weekly_minutes)} · {fmtWorkDays(c.work_days)}
                {c.note && ` — ${c.note}`} ({c.actor}, {fmtDate(c.created_at)})
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
