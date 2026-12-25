import { useCallback, useEffect, useRef, useState } from 'react';
import type { Employee, TimesheetDetail, TimesheetRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, fmtEur, fmtHm, statusLabel } from '../format';
import { Can, useCan } from '../access';
import { t, tx } from '../i18n';

/** The history keeps the words of the code; these are what is shown for them. */
const ACTION_LABELS: Record<string, string> = { submit: t('SUBMIT{#done}'), withdraw: t('WITHDRAW{#done}'), approve: t('APPROVE{#done}'), reject: t('REJECT{#done}') };
const STATUS_WORDS: Record<string, string> = { draft: t('draft{#status}'), submitted: t('submitted'), approved: t('approved') };

interface Props {
  /** From a link: whose week to open. */
  link?: { employee?: number; week?: string };
  /**
   * The employee the signed-in identity is (`GET /api/me`), or null. Below
   * `manage` the server lets a person write only their own time
   * (server/ownership.ts), so the sheet is locked to it.
   */
  ownEmployeeId: number | null;
  onAuthLost: () => void;
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === 'approved' ? 'badge--active' : status === 'submitted' ? 'badge--submitted' : '';
  return <span className={`badge ${cls}`}>{statusLabel(status)}</span>;
}

export function TimesheetsView({ link, ownEmployeeId, onAuthLost }: Props) {
  const canManage = useCan('manage');
  // Below `manage` there is only one's own sheet to read, whatever the level.
  const lockedToSelf = !canManage;
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState<number | null>(null);
  const [weeks, setWeeks] = useState<TimesheetRow[]>([]);
  const [open, setOpen] = useState<TimesheetDetail | null>(null);
  const [error, setError] = useState('');
  const linked = useRef(link);

  useEffect(() => {
    void (async () => {
      try {
        const { employees: emps } = await api.employees();
        setEmployees(emps);
        if (lockedToSelf) setEmployeeId(ownEmployeeId);
        else if (emps.length > 0) setEmployeeId(emps.find((e) => e.id === linked.current?.employee)?.id ?? ownEmployeeId ?? emps[0]!.id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      }
    })();
  }, [onAuthLost, lockedToSelf, ownEmployeeId]);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const loadWeeks = useCallback(async () => {
    const asked = ++latest.current;
    if (employeeId === null) return;
    try {
      const { timesheets } = await api.timesheets(employeeId);
      if (asked !== latest.current) return;
      setWeeks(timesheets);
      setError('');
    } catch (err) {
      if (asked !== latest.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [employeeId, onAuthLost]);

  /** The person on screen now. A week of the one before must not open under this one: "approve" goes by the name. */
  const shown = useRef(employeeId);
  shown.current = employeeId;

  useEffect(() => {
    void loadWeeks();
    setOpen(null);
    // The week a link names, once, and only under the person it names.
    if (employeeId === null || !linked.current) return;
    const { employee, week } = linked.current;
    linked.current = undefined;
    if (!week || employee !== employeeId) return;
    api.timesheet(employeeId, week).then(
      (detail) => shown.current === employeeId && setOpen(detail),
      (err: unknown) => setError(err instanceof Error ? err.message : t('Failed to load week')),
    );
  }, [loadWeeks, employeeId]);

  async function openWeek(week: TimesheetRow) {
    if (employeeId === null) return;
    try {
      const detail = await api.timesheet(employeeId, week.week_start);
      if (shown.current === employeeId) setOpen(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to load week'));
    }
  }

  async function act(action: 'submit' | 'withdraw' | 'approve' | 'reject', week: string) {
    if (employeeId === null) return;
    setError('');
    try {
      let detail: TimesheetDetail;
      if (action === 'submit') detail = await api.submitWeek(employeeId, week);
      else if (action === 'withdraw') detail = await api.withdrawWeek(employeeId, week);
      else if (action === 'approve') detail = await api.approveWeek(employeeId, week, null);
      else {
        const note = prompt(t('Rejection note (optional):'));
        if (note === null) return; // cancelled: not a rejection without a reason
        detail = await api.rejectWeek(employeeId, week, note.trim() || null);
      }
      if (shown.current !== employeeId) return;
      setOpen(detail);
      await loadWeeks();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Action failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.02 · WEEKLY APPROVAL')}</div>
          <h1 className="resource__title">{t('Timesheets')}</h1>
          <p className="resource__desc">
            {tx("Entries roll up into a per-week timesheet: {steps}. A submitted week's entries are locked; withdrawing or rejecting it sends it back to draft, a rejection with its reason. Every transition is written to an append-only history.", {
              steps: <span className="mono">{t('draft → submitted → approved')}</span>,
            })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {lockedToSelf && ownEmployeeId === null && (
        <div className="resource__error mono" role="alert">{t('NO EMPLOYEE RECORD CARRIES YOUR EMAIL — ASK A MANAGER TO ADD IT')}</div>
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
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Week')}</th>
              <th>{t('Status')}</th>
              <th>{t('Total')}</th>
              <th>{t('Billable')}</th>
              <th>{t('Amount')}</th>
              <th>{t('Entries')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((w) => (
              <tr key={w.week_start}>
                <td className="mono">
                  {fmtDate(w.week_start)} – {fmtDate(w.week_end)}
                </td>
                <td>
                  <StatusBadge status={w.status} />
                </td>
                <td className="mono">{fmtHm(w.total_minutes)}</td>
                <td className="mono">{fmtHm(w.billable_minutes)}</td>
                <td className="mono">{fmtEur(w.billable_cents)}</td>
                <td className="mono">{w.entry_count}</td>
                <td>
                  <div className="table__rowactions">
                    <button className="rowbtn" onClick={() => void openWeek(w)}>
                      {t('VIEW')}
                    </button>
                    {w.status === 'draft' && (
                      <Can>
                        <button
                          className="rowbtn"
                          onClick={() => void act('submit', w.week_start)}
                          disabled={w.entry_count === 0}
                        >
                          {t('SUBMIT')}
                        </button>
                      </Can>
                    )}
                    {w.status === 'submitted' && (
                      <>
                        <Can>
                          <button className="rowbtn" onClick={() => void act('withdraw', w.week_start)}>
                            {t('WITHDRAW')}
                          </button>
                        </Can>
                        <Can level="manage">
                          <button className="rowbtn" onClick={() => void act('approve', w.week_start)}>
                            {t('APPROVE')}
                          </button>
                        </Can>
                        <Can level="manage">
                          <button
                            className="rowbtn rowbtn--danger"
                            onClick={() => void act('reject', w.week_start)}
                          >
                            {t('REJECT')}
                          </button>
                        </Can>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {weeks.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO ACTIVITY FOR THIS EMPLOYEE')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {open && (
        <div className="detail">
          <div className="section-title mono">
            {t('WEEK {week_start} – {week_end} ·', { week_start: fmtDate(open.week_start), week_end: fmtDate(open.week_end) })} <StatusBadge status={open.status} />
          </div>

          <div className="section-title mono">{t('BY PROJECT')}</div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('Project')}</th>
                  <th>{t('Client')}</th>
                  <th>{t('Total')}</th>
                  <th>{t('Billable')}</th>
                  <th>{t('Amount')}</th>
                </tr>
              </thead>
              <tbody>
                {open.by_project.map((r) => (
                  <tr key={r.project_id}>
                    <td>{r.project_name}</td>
                    <td className="mono">{r.client ?? '—'}</td>
                    <td className="mono">{fmtHm(r.total_minutes)}</td>
                    <td className="mono">{fmtHm(r.billable_minutes)}</td>
                    <td className="mono">{fmtEur(r.billable_cents)}</td>
                  </tr>
                ))}
                {open.by_project.length === 0 && (
                  <tr>
                    <td className="table__empty mono" colSpan={5}>
                      {t('NO ENTRIES')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="section-title mono">{t('HISTORY')}</div>
          {open.events.length === 0 ? (
            <p className="resource__desc">{t('No status changes yet.')}</p>
          ) : (
            <div className="events">
              {open.events.map((ev) => (
                <div key={ev.id} className="event mono">
                  <span className="event__action">{ACTION_LABELS[ev.action] ?? ev.action.toUpperCase()}</span>
                  <span className="event__flow">
                    {STATUS_WORDS[ev.from_status] ?? ev.from_status} → {STATUS_WORDS[ev.to_status] ?? ev.to_status}
                  </span>
                  <span className="event__meta">
                    {ev.actor} · {fmtDate(ev.created_at)}
                    {ev.note ? ` · “${ev.note}”` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
