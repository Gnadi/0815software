import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { CalendarDay, CalendarRow, Employee, LeaveBalance, LeaveRequest, LeaveStatus, LeaveType, ShownLeaveType } from '../../shared/types';
import { api, ApiError } from '../api';
import { Can, useCan } from '../access';
import { fmtDate, fmtDays, fmtMonth, todayIso } from '../format';
import { LeaveSettingsPanel } from './LeaveSettingsPanel';
import { t } from '../i18n';

/**
 * Absences: vacation, sick leave and the rest, next to the time they replace.
 * Days are never typed in — the server derives them from the dates, the
 * person's work days and the holiday calendar (server/leave.ts), and the
 * balance from the entitlement ledger minus approved vacation.
 */

interface Props {
  /** From a link: whose absences, and of which year. */
  link?: { employee?: number; year?: number };
  /** The employee the signed-in identity is (`GET /api/me`), or null. */
  ownEmployeeId: number | null;
  onAuthLost: () => void;
}

export const LEAVE_LABEL: Record<ShownLeaveType, string> = {
  vacation: t('Vacation'),
  sick: t('Sick leave'),
  special: t('Special leave'),
  unpaid: t('Unpaid leave'),
  comp_time: t('Comp time'),
  absent: t('Absent'),
};

/** One letter per type for the calendar grid; the title carries the word. */
const LEAVE_MARK: Record<ShownLeaveType, string> = {
  vacation: t('V{#vacation}'),
  sick: t('S{#sick}'),
  special: t('X{#special leave}'),
  unpaid: t('U{#unpaid}'),
  comp_time: t('C{#comp time}'),
  absent: t('A{#absent}'),
};

const STATUS_LABELS: Record<LeaveStatus, string> = { requested: t('REQUESTED{#leave}'), approved: t('APPROVED'), rejected: t('REJECTED'), withdrawn: t('WITHDRAWN') };
const STATUS_WORDS: Record<string, string> = { requested: t('requested'), approved: t('approved') };

function StatusBadge({ status }: { status: LeaveStatus }) {
  const cls = status === 'approved' ? 'badge--active' : status === 'requested' ? 'badge--submitted' : 'badge--offboarded';
  return <span className={`badge ${cls}`}>{STATUS_LABELS[status]}</span>;
}

const thisYear = () => new Date().getFullYear();
const thisMonth = () => todayIso().slice(0, 7);

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

export function AbsencesView({ link, ownEmployeeId, onAuthLost }: Props) {
  const canManage = useCan('manage');
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState<number | null>((canManage ? link?.employee : undefined) ?? ownEmployeeId);
  const [year, setYear] = useState(link?.year ?? thisYear());
  const [balance, setBalance] = useState<LeaveBalance | null>(null);
  const [requests, setRequests] = useState<LeaveRequest[]>([]);
  const [toDecide, setToDecide] = useState<LeaveRequest[]>([]);
  const [month, setMonth] = useState(thisMonth());
  const [calendar, setCalendar] = useState<{ days: CalendarDay[]; rows: CalendarRow[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [type, setType] = useState<LeaveType>('vacation');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [halfDay, setHalfDay] = useState(false);
  const [note, setNote] = useState('');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  useEffect(() => {
    void api.employees().then(
      ({ employees: list }) => {
        setEmployees(list);
        // A manager without an employee record of their own starts on the first person.
        setEmployeeId((current) => current ?? (canManage ? (list[0]?.id ?? null) : null));
      },
      handle,
    );
  }, [handle, canManage]);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      if (employeeId !== null) {
        const [b, r] = await Promise.all([api.leaveBalance(employeeId, year), api.leaveRequests({ employee_id: employeeId, year })]);
        if (asked !== latest.current) return;
        setBalance(b);
        setRequests(r.requests);
      }
      if (canManage) setToDecide((await api.leaveRequests({ to_decide: true })).requests);
    } catch (err) {
      if (asked !== latest.current) return;
      handle(err);
    }
  }, [employeeId, year, canManage, handle]);

  const latestMonth = useRef(0);
  const loadCalendar = useCallback(async () => {
    const asked = ++latestMonth.current;
    try {
      const found = await api.leaveCalendar(month);
      if (asked !== latestMonth.current) return;
      setCalendar(found);
    } catch (err) {
      if (asked !== latestMonth.current) return;
      handle(err);
    }
  }, [month, handle]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    void loadCalendar();
  }, [loadCalendar]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await Promise.all([load(), loadCalendar()]);
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await api.requestLeave({
        employee_id: employeeId ?? undefined,
        type,
        start_date: start,
        end_date: halfDay ? start : end || start,
        half_day: halfDay,
        note: note || null,
      });
      setStart('');
      setEnd('');
      setHalfDay(false);
      setNote('');
    });
  }

  const own = employeeId !== null && employeeId === ownEmployeeId;
  const person = employees.find((e) => e.id === employeeId);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.06 · ABSENCES')}</div>
          <h1 className="resource__title">{t('Absences')}</h1>
          <p className="resource__desc">
            {t('Vacation is requested and approved by a manager — never by the person themselves. Sick leave is recorded, not asked for. Only the person and managers see what kind of absence it is; everyone else sees “absent”, once it is approved. Days are counted from work days and the holiday calendar.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {employeeId === null && !canManage && (
        <div className="lockbar mono">{t('NO EMPLOYEE RECORD CARRIES YOUR LOGIN — ASK A MANAGER TO ADD YOUR EMAIL TO ONE.')}</div>
      )}

      <div className="toolbar">
        {canManage && (
          <select aria-label={t('Person')} className="field__input field__input--narrow" value={employeeId ?? ''} onChange={(e) => setEmployeeId(Number(e.target.value))}>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.id === ownEmployeeId ? t('{name} (you)', { name: e.name }) : e.name}
              </option>
            ))}
          </select>
        )}
        <select aria-label={t('Year')} className="field__input field__input--narrow" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[...new Set([thisYear() - 1, thisYear(), thisYear() + 1, year])].map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        {person && <span className="toolbar__count mono">{t('WORKS {days}', { days: person.work_days.split('').map((d) => t('MTWTFSS{#Monday to Sunday, one letter each}')[Number(d) - 1]).join(' ') })}</span>}
      </div>

      {balance && (
        <div className="stat-row">
          <div className="stat">
            <div className="stat__label mono">{t('ENTITLED {year}', { year })}</div>
            <div className="stat__value">{fmtDays(balance.entitled)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('TAKEN')}</div>
            <div className="stat__value">{fmtDays(balance.taken)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('PENDING{#leave days}')}</div>
            <div className="stat__value">{fmtDays(balance.pending)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('FREE{#leave days}')}</div>
            <div className="stat__value">{fmtDays(balance.free)}</div>
          </div>
        </div>
      )}

      {employeeId !== null && (own || canManage) && (
        <Can>
          <form className="editbar" onSubmit={submit}>
            <select aria-label={t('Kind of absence')} className="field__input field__input--narrow" value={type} onChange={(e) => setType(e.target.value as LeaveType)}>
              {(Object.keys(LEAVE_LABEL) as ShownLeaveType[])
                .filter((kind): kind is LeaveType => kind !== 'absent')
                .map((kind) => (
                  <option key={kind} value={kind}>
                    {LEAVE_LABEL[kind]}
                  </option>
                ))}
            </select>
            <input aria-label={t('First day')} className="field__input field__input--narrow" type="date" required value={start} onChange={(e) => setStart(e.target.value)} title={t('First day')} />
            {!halfDay && <input aria-label={t('Last day — empty for one day')} className="field__input field__input--narrow" type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} title={t('Last day — empty for one day')} />}
            <label className="inline-check mono">
              <input type="checkbox" checked={halfDay} onChange={(e) => setHalfDay(e.target.checked)} /> {t('HALF DAY')}
            </label>
            {type === 'sick' ? (
              <span className="field__hint">{t('The dates are enough — no reason, no diagnosis. Also during vacation.')}</span>
            ) : (
              <input aria-label={t('Note (optional)')} className="field__input" placeholder={t('Note (optional)')} value={note} onChange={(e) => setNote(e.target.value)} />
            )}
            <button className="btn btn--primary" type="submit" disabled={busy || start === ''}>
              {own || !person
                ? type === 'sick'
                  ? t('RECORD →')
                  : t('REQUEST →')
                : type === 'sick'
                  ? t('RECORD FOR {name} →', { name: person.name.toUpperCase() })
                  : t('REQUEST FOR {name} →', { name: person.name.toUpperCase() })}
            </button>
          </form>
        </Can>
      )}

      {canManage && (
        <>
          <div className="section-title mono">{t('TO DECIDE ({count})', { count: toDecide.length })}</div>
          <RequestTable requests={toDecide} showPerson busy={busy} run={run} empty={t('NOTHING WAITING')} />
        </>
      )}

      {employeeId !== null && (
        <>
          <div className="section-title mono">
            {own ? t('YOUR ABSENCES {year}', { year }) : t('{name} · ABSENCES {year}', { name: person?.name.toUpperCase(), year })}
          </div>
          <RequestTable requests={requests} busy={busy} run={run} empty={t('NONE IN THIS YEAR')} />
        </>
      )}

      <div className="section-title mono">
        {t('TEAM CALENDAR')} ·{' '}
        <button type="button" className="rowbtn mono" onClick={() => setMonth(shiftMonth(month, -1))}>
          ←
        </button>{' '}
        {fmtMonth(month)}{' '}
        <button type="button" className="rowbtn mono" onClick={() => setMonth(shiftMonth(month, 1))}>
          →
        </button>
      </div>
      {calendar && <TeamCalendar days={calendar.days} rows={calendar.rows} />}

      <Can level="manage">
        <LeaveSettingsPanel year={year} onSaved={() => void Promise.all([load(), loadCalendar()])} onError={handle} />
      </Can>
    </div>
  );
}

function RequestTable({
  requests,
  showPerson = false,
  busy,
  run,
  empty,
}: {
  requests: LeaveRequest[];
  showPerson?: boolean;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<void>;
  empty: string;
}) {
  const cols = showPerson ? 7 : 6;
  const [correcting, setCorrecting] = useState<number | null>(null);
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {showPerson && <th>{t('Person')}</th>}
            <th>{t('Type')}</th>
            <th>{t('From – to')}</th>
            <th>{t('Days')}</th>
            <th>{t('Status')}</th>
            <th>{t('Note')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {requests.length === 0 && (
            <tr>
              <td className="table__empty mono" colSpan={cols}>
                {empty}
              </td>
            </tr>
          )}
          {requests.map((r) => (
            <Fragment key={r.id}>
            <tr>
              {showPerson && <td>{r.employee_name}</td>}
              <td>{LEAVE_LABEL[r.type]}</td>
              <td className="mono">
                {fmtDate(r.start_date)}
                {r.end_date !== r.start_date && <> – {fmtDate(r.end_date)}</>}
                {r.half_day && ' (½)'}
              </td>
              <td className="mono">{fmtDays(r.days)}</td>
              <td>
                <StatusBadge status={r.status} />
                {r.decided_by && <span className="table__id"> {r.decided_by}</span>}
              </td>
              <td className="cell-note">
                {r.note}
                {r.decision_note && <> — {r.decision_note}</>}
                {r.certificate === 'missing' && t('During vacation — the days come back once a certificate is seen')}
                {r.certificate === 'seen' && t('Certificate seen')}
              </td>
              <td>
                <div className="table__rowactions">
                  {r.can_decide && (
                    <>
                      <button className="rowbtn" disabled={busy} onClick={() => void run(() => api.approveLeave(r.id, null))}>
                        {t('APPROVE')}
                      </button>
                      <button
                        className="rowbtn rowbtn--danger"
                        disabled={busy}
                        onClick={() => {
                          const why = window.prompt(t('Why is it rejected? The person sees this.'));
                          if (why && why.trim()) void run(() => api.rejectLeave(r.id, why.trim()));
                        }}
                      >
                        {t('REJECT')}
                      </button>
                    </>
                  )}
                  {r.can_withdraw && (
                    <button
                      className="rowbtn"
                      disabled={busy}
                      onClick={() => {
                        if (confirm(t('Withdraw this absence?'))) void run(() => api.withdrawLeave(r.id));
                      }}
                    >
                      {t('WITHDRAW')}
                    </button>
                  )}
                  {r.can_certify && (
                    <button
                      className="rowbtn"
                      disabled={busy}
                      title={t('A medical certificate was presented: the proven days no longer count as vacation')}
                      onClick={() => void run(() => api.certifyLeave(r.id))}
                    >
                      {t('CERTIFICATE SEEN')}
                    </button>
                  )}
                  {r.can_correct && (
                    <button className="rowbtn" disabled={busy} aria-expanded={correcting === r.id} onClick={() => setCorrecting(correcting === r.id ? null : r.id)}>
                      {t('CORRECT')}
                    </button>
                  )}
                </div>
              </td>
            </tr>
            {correcting === r.id && (
              <tr>
                <td colSpan={cols}>
                  <CorrectionForm request={r} busy={busy} run={run} onDone={() => setCorrecting(null)} />
                </td>
              </tr>
            )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What really happened: the person was back earlier, or was not away at all. */
function CorrectionForm({ request: r, busy, run, onDone }: { request: LeaveRequest; busy: boolean; run: (action: () => Promise<unknown>) => Promise<void>; onDone: () => void }) {
  const single = r.start_date === r.end_date;
  const [cancel, setCancel] = useState(single);
  const [end, setEnd] = useState('');
  const [why, setWhy] = useState('');
  const sick = r.type === 'sick';
  return (
    <form
      className="editbar"
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await api.correctLeave(r.id, cancel ? null : end, sick ? null : why.trim());
          onDone();
        });
      }}
    >
      {!cancel && (
        <label className="inline-check mono">
          {t('NEW LAST DAY')} <input className="field__input field__input--narrow" type="date" required min={r.start_date} max={r.end_date} value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      )}
      <label className="inline-check mono">
        <input type="checkbox" checked={cancel} disabled={single} onChange={(e) => setCancel(e.target.checked)} /> {t('NOT AWAY AT ALL')}
      </label>
      {!sick && <input className="field__input" required maxLength={300} placeholder={t('Why — the person sees this')} aria-label={t('Why')} value={why} onChange={(e) => setWhy(e.target.value)} />}
      <button className="btn btn--primary" type="submit" disabled={busy}>
        {cancel ? t('CANCEL THIS ABSENCE') : t('SAVE CORRECTION')}
      </button>
    </form>
  );
}

function TeamCalendar({ days, rows }: { days: CalendarDay[]; rows: CalendarRow[] }) {
  return (
    <div className="table-wrap">
      <table className="table leavecal">
        <thead>
          <tr>
            <th>{t('Person')}</th>
            {days.map((d) => (
              <th key={d.date} className={`leavecal__day ${d.holiday || d.weekday > 5 ? 'is-off' : ''}`} title={d.holiday ?? undefined}>
                {Number(d.date.slice(8))}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const byDate = new Map(row.absences.map((a) => [a.date, a]));
            return (
              <tr key={row.employee_id}>
                <td>{row.employee_name}</td>
                {days.map((d) => {
                  const a = byDate.get(d.date);
                  return (
                    <td
                      key={d.date}
                      className={`leavecal__cell mono ${d.holiday || d.weekday > 5 ? 'is-off' : ''} ${a ? (a.status === 'approved' ? 'is-approved' : 'is-requested') : ''}`}
                      title={a ? `${a.half ? t('{kind} (half day)', { kind: LEAVE_LABEL[a.type] }) : LEAVE_LABEL[a.type]} · ${STATUS_WORDS[a.status] ?? a.status}` : (d.holiday ?? undefined)}
                    >
                      {a ? `${LEAVE_MARK[a.type]}${a.half ? '½' : ''}` : ''}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="toolbar__count mono">
        {t('{kinds} · FILLED = APPROVED, OUTLINED = REQUESTED · SHADED = WEEKEND OR HOLIDAY', { kinds: Object.entries(LEAVE_MARK)
          .map(([kind, m]) => `${m} ${LEAVE_LABEL[kind as ShownLeaveType]}`)
          .join(' · ') })}
      </div>
    </div>
  );
}
