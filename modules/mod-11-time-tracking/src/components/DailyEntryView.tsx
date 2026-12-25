import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rateOn } from '../../shared/rates';
import type { DaySheet, Employee, Project } from '../../shared/types';
import { api, ApiError } from '../api';
import { newClientId } from '../pwa/outbox';
import { useBusy } from '../busy';
import { addDays, fmtDate, fmtEur, fmtHm, parseDuration, statusLabel, todayIso } from '../format';
import { Can, useCan } from '../access';
import { TimerWidget } from './TimerWidget';
import { fmtTime } from '../when';
import { language, t, tx } from '../i18n';

interface Props {
  /**
   * The employee the signed-in identity is (`GET /api/me`), or null. Below
   * `manage` the server lets a person write only their own time
   * (server/ownership.ts), so the sheet is locked to it.
   */
  ownEmployeeId: number | null;
  onAuthLost: () => void;
}

interface RowDraft {
  project_id: string;
  task_id: string;
  hours: string; // "1:30" or "90m" or "1.5"
  billable: boolean | null;
  note: string;
}

const EMPTY_ROW: RowDraft = { project_id: '', task_id: '', hours: '', billable: null, note: '' };

const DRAFT_KEY = 'mod11.dailyDraft';

function timerTitle(timer: { started_at: string; stopped_at: string; capped: boolean }): string {
  const times = { from: fmtTime(timer.started_at), to: fmtTime(timer.stopped_at) };
  return timer.capped ? t('Timer {from}–{to} · capped: the clock ran on past midnight or the daily maximum', times) : t('Timer {from}–{to}', times);
}

export function DailyEntryView({ ownEmployeeId, onAuthLost }: Props) {
  const canManage = useCan('manage');
  // Below `manage` there is only one's own sheet to read, whatever the level.
  const lockedToSelf = !canManage;
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [employeeId, setEmployeeId] = useState<number | null>(null);
  const [date, setDate] = useState<string>(todayIso());
  const [sheet, setSheet] = useState<DaySheet | null>(null);
  const [error, setError] = useState('');
  const [row, setRow] = useState<RowDraft>(EMPTY_ROW);
  const restored = useRef(false);

  // Load reference data once.
  useEffect(() => {
    void (async () => {
      try {
        const [{ employees: emps }, { projects: projs }] = await Promise.all([
          api.employees(),
          api.projects(true),
        ]);
        setEmployees(emps);
        setProjects(projs);
        if (lockedToSelf) setEmployeeId(ownEmployeeId);
        else if (emps.length > 0) setEmployeeId((cur) => cur ?? ownEmployeeId ?? emps[0]!.id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      }
    })();
  }, [onAuthLost, lockedToSelf, ownEmployeeId]);

  // OFFLINE TOUCH: restore an in-progress row draft from localStorage so
  // an accidental reload never loses what you were typing.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DRAFT_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as { employeeId?: number; date?: string; row?: RowDraft };
        if (parsed.row) setRow(parsed.row);
        if (parsed.employeeId && !lockedToSelf) setEmployeeId(parsed.employeeId);
        if (parsed.date) setDate(parsed.date);
      }
    } catch {
      /* ignore malformed draft */
    }
    restored.current = true;
  }, []);

  // Persist the in-progress row draft on every change (after the restore).
  useEffect(() => {
    if (!restored.current) return;
    const isBlank = row.project_id === '' && row.hours === '' && row.note === '';
    if (isBlank) localStorage.removeItem(DRAFT_KEY);
    else localStorage.setItem(DRAFT_KEY, JSON.stringify({ employeeId, date, row }));
  }, [row, employeeId, date]);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const loadSheet = useCallback(async () => {
    const asked = ++latest.current;
    if (employeeId === null) return;
    try {
      const found = await api.day(employeeId, date);
      if (asked !== latest.current) return;
      setSheet(found);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [employeeId, date, onAuthLost]);

  useEffect(() => {
    void loadSheet();
  }, [loadSheet]);

  const selectedProject = useMemo(
    () => projects.find((p) => String(p.id) === row.project_id),
    [projects, row.project_id],
  );

  const parsedMinutes = parseDuration(row.hours);
  const canAdd =
    employeeId !== null && row.project_id !== '' && parsedMinutes !== null && !sheet?.locked;

  const { busy, once } = useBusy();
  /** What was sent last, and under which name: the same row sent again is the same entry. */
  const sent = useRef<{ row: string; clientId: string } | null>(null);

  async function addRow() {
    if (!canAdd || employeeId === null) return;
    setError('');
    try {
      const values = {
        employee_id: employeeId,
        project_id: Number(row.project_id),
        task_id: row.task_id ? Number(row.task_id) : null,
        entry_date: date,
        minutes: parsedMinutes,
        billable: row.billable, // null ⇒ inherit project default
        note: row.note || null,
      };
      if (sent.current?.row !== JSON.stringify(values)) sent.current = { row: JSON.stringify(values), clientId: newClientId() };
      await api.createEntry({ ...values, client_id: sent.current.clientId });
      sent.current = null;
      setRow(EMPTY_ROW);
      localStorage.removeItem(DRAFT_KEY);
      await loadSheet();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to add entry'));
    }
  }

  async function deleteRow(id: number, duration: string, project: string) {
    if (!window.confirm(t('Delete {duration} on {project}?', { duration, project }))) return;
    setError('');
    try {
      await api.deleteEntry(id);
      await loadSheet();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to delete'));
    }
  }

  const effectiveBillable = row.billable ?? selectedProject?.billable_default ?? true;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.01 · DAILY ENTRY')}</div>
          <h1 className="resource__title">{t('Daily Entry')}</h1>
          <p className="resource__desc">
            {tx('Pick a person and a day, then add rows fast. Durations accept {minutes}, {clock} or {hours}. Your in-progress row survives a reload (saved locally). Entries in a submitted or approved week are locked.', {
              minutes: <span className="mono">90</span>,
              clock: <span className="mono">1:30</span>,
              hours: <span className="mono">{(1.5).toLocaleString(language())}</span>,
            })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {lockedToSelf && ownEmployeeId === null && (
        <div className="resource__error mono" role="alert">{t('NO EMPLOYEE RECORD CARRIES YOUR EMAIL — ASK A MANAGER TO ADD IT')}</div>
      )}

      {employeeId !== null && date === todayIso() && (
        <TimerWidget key={employeeId} employeeId={employeeId} onStopped={() => void loadSheet()} onError={(err) => setError(err instanceof Error ? err.message : t('Request failed'))} />
      )}

      <div className="toolbar">
        <select aria-label={t('Person')}
          className="field__input toolbar__filter"
          value={employeeId ?? ''}
          disabled={lockedToSelf}
          onChange={(e) => setEmployeeId(Number(e.target.value))}
        >
          {employees.map((emp) => (
            <option key={emp.id} value={emp.id}>
              {emp.name}
            </option>
          ))}
        </select>
        <button className="rowbtn" onClick={() => setDate(addDays(date, -1))}>
          {t('‹ PREV')}
        </button>
        <input aria-label={t('Date')}
          className="field__input toolbar__filter"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <button className="rowbtn" onClick={() => setDate(addDays(date, 1))}>
          {t('NEXT ›')}
        </button>
        <button className="rowbtn" onClick={() => setDate(todayIso())}>
          {t('TODAY')}
        </button>
        {sheet && (
          <span className="toolbar__count mono">
            {t('WEEK {week_start} · {status}', { week_start: fmtDate(sheet.week_start), status: statusLabel(sheet.timesheet_status) })}
          </span>
        )}
      </div>

      {sheet?.locked && (
        <div className="lockbar mono">
          {t('⚿ THIS WEEK IS SUBMITTED OR APPROVED — ENTRIES ARE LOCKED. While it is only submitted, withdraw it under Timesheets to edit again.')}
        </div>
      )}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Project')}</th>
              <th>{t('Task')}</th>
              <th>{t('Duration')}</th>
              <th>{t('Billable')}</th>
              <th>{t('Amount')}</th>
              <th>{t('Note')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sheet?.entries.map((entry) => (
              <tr key={entry.id}>
                <td>{entry.project_name}</td>
                <td className="mono">{entry.task_name ?? '—'}</td>
                <td className="mono" title={entry.timer ? timerTitle(entry.timer) : undefined}>
                  {fmtHm(entry.minutes)}
                  {entry.timer && <span className={entry.timer.capped ? 'qty-neg' : 'table__id'}> {entry.timer.capped ? t('⏱ CAPPED') : '⏱'}</span>}
                </td>
                <td>
                  {entry.billable ? (
                    <span className="badge badge--active">{t('BILLABLE')}</span>
                  ) : (
                    <span className="badge">{t('NON-BILL')}</span>
                  )}
                </td>
                <td className="mono">{entry.billable ? fmtEur(entry.billable_cents) : '—'}</td>
                <td className="cell-note">{entry.note ?? ''}</td>
                <td>
                  <Can>
                    <button
                      className="rowbtn rowbtn--danger"
                      onClick={() => void once(() => deleteRow(entry.id, fmtHm(entry.minutes), entry.project_name))}
                      disabled={entry.locked || busy}
                      title={entry.locked ? t('Submitted or approved week — locked') : ''}
                    >
                      {t('DEL')}
                    </button>
                  </Can>
                </td>
              </tr>
            ))}
            {sheet && sheet.entries.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO ENTRIES FOR {date}', { date: fmtDate(date) })}
                </td>
              </tr>
            )}
            {sheet && !sheet.locked && (
              <Can>
                <tr className="addrow">
                  <td>
                    <select aria-label={t('Project')}
                      className="field__input"
                      value={row.project_id}
                      onChange={(e) => setRow({ ...row, project_id: e.target.value, task_id: '' })}
                    >
                      <option value="">{t('— project —')}</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <select aria-label={t('Task')}
                      className="field__input"
                      value={row.task_id}
                      onChange={(e) => setRow({ ...row, task_id: e.target.value })}
                      disabled={!selectedProject || selectedProject.tasks.length === 0}
                    >
                      <option value="">{t('— none —')}</option>
                      {selectedProject?.tasks
                        .filter((task) => task.active)
                        .map((task) => (
                          <option key={task.id} value={task.id}>
                            {task.name}
                          </option>
                        ))}
                    </select>
                  </td>
                  <td>
                    <input aria-label={t('Time, e.g. 1:30')}
                      className="field__input field__input--narrow mono"
                      placeholder="1:30"
                      value={row.hours}
                      onChange={(e) => setRow({ ...row, hours: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void once(addRow);
                      }}
                    />
                    {row.hours.trim() !== '' && (
                      <span className={`field__read mono ${parsedMinutes === null ? 'field__read--bad' : ''}`}>
                        {parsedMinutes === null ? t('e.g. 1:30, 1,5 or 90m') : `= ${fmtHm(parsedMinutes)}`}
                      </span>
                    )}
                  </td>
                  <td>
                    <button
                      className={`toggle mono ${effectiveBillable ? 'is-on' : ''}`}
                      onClick={() => setRow({ ...row, billable: !effectiveBillable })}
                    >
                      {effectiveBillable ? t('BILLABLE') : t('NON-BILL')}
                    </button>
                  </td>
                  <td className="mono">
                    {parsedMinutes !== null && effectiveBillable && selectedProject
                      ? fmtEur(Math.round((parsedMinutes * rateOn(selectedProject.rates, date)) / 60))
                      : '—'}
                  </td>
                  <td>
                    <input aria-label={t('Note')}
                      className="field__input"
                      placeholder={t('note')}
                      value={row.note}
                      onChange={(e) => setRow({ ...row, note: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void once(addRow);
                      }}
                    />
                  </td>
                  <td>
                    <button className="btn btn--primary btn--sm" onClick={() => void once(addRow)} disabled={!canAdd || busy}>
                      {t('ADD')}
                    </button>
                  </td>
                </tr>
              </Can>
            )}
          </tbody>
        </table>
      </div>

      {sheet && (
        <div className="stat-row">
          <div className="stat">
            <div className="stat__label mono">{t('DAY TOTAL')}</div>
            <div className="stat__value">{fmtHm(sheet.total_minutes)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('BILLABLE')}</div>
            <div className="stat__value">{fmtHm(sheet.billable_minutes)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('BILLABLE AMOUNT')}</div>
            <div className="stat__value">{fmtEur(sheet.billable_cents)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('REMAINING TODAY')}</div>
            <div className="stat__value">{fmtHm(sheet.remaining_minutes)}</div>
          </div>
        </div>
      )}
    </div>
  );
}
