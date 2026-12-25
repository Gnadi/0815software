import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Employee, FlexAccount, FlexDay, FlexEntry, FlexKind, LeaveSettings } from '../../shared/types';
import { api, ApiError, flexCsvUrl } from '../api';
import { Can, useCan } from '../access';
import { fmtDate, fmtHm, fmtMonth, fmtSignedHm, todayIso, parseHours } from '../format';
import { LEAVE_LABEL } from './AbsencesView';
import { t } from '../i18n';

/**
 * Flexitime and overtime. Every figure is derived on the server
 * (server/flextime.ts) from the time recorded, each day's target and the
 * absences; the only thing typed here is what the days cannot say — the
 * balance brought in, a correction, overtime paid out.
 */

interface Props {
  ownEmployeeId: number | null;
  onAuthLost: () => void;
}

const WEEKDAY = ['', t('Mo'), t('Tu'), t('We'), t('Th'), t('Fr'), t('Sa'), t('Su')];
const KIND_LABEL: Record<FlexKind, string> = { opening: t('Opening balance'), adjustment: t('Correction'), payout: t('Overtime paid out') };

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

export function FlexView({ ownEmployeeId, onAuthLost }: Props) {
  const canManage = useCan('manage');
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState<number | null>(ownEmployeeId);
  const [account, setAccount] = useState<FlexAccount | null>(null);
  const [month, setMonth] = useState(() => todayIso().slice(0, 7));
  const [days, setDays] = useState<FlexDay[]>([]);
  const [entries, setEntries] = useState<FlexEntry[]>([]);
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof api.flexOverview>>['rows']>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  useEffect(() => {
    void api.employees().then(({ employees: list }) => {
      setEmployees(list);
      setEmployeeId((current) => current ?? (canManage ? (list.find((e) => e.weekly_minutes !== null)?.id ?? list[0]?.id ?? null) : null));
    }, handle);
  }, [handle, canManage]);

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      if (employeeId !== null) {
        const [a, d, e] = await Promise.all([api.flexAccount(employeeId), api.flexDays(employeeId, month), api.flexEntries(employeeId)]);
        if (asked !== latest.current) return;
        setAccount(a);
        setDays(d.days);
        setEntries(e.entries);
      }
      if (canManage) setOverview((await api.flexOverview()).rows);
    } catch (err) {
      if (asked !== latest.current) return;
      handle(err);
    }
  }, [employeeId, month, canManage, handle]);

  useEffect(() => {
    void load();
  }, [load]);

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

  const tone = (minutes: number) => (minutes < 0 ? 'qty-neg' : minutes > 0 ? 'qty-pos' : '');

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.07 · FLEXITIME')}</div>
          <h1 className="resource__title">{t('Flexitime & overtime')}</h1>
          <p className="resource__desc">
            {t('Each day asks for its share of the weekly hours; holidays ask for nothing; vacation, sick, special and unpaid leave cover the day, comp time is taken from the balance. The balance is what was worked minus what was due — overtime is the part above the cap.')}
          </p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={flexCsvUrl(month)}>
            {t('PAYROLL CSV {month} ↓', { month: fmtMonth(month) })}
          </a>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        {canManage && (
          <select aria-label={t('Person')} className="field__input field__input--narrow" value={employeeId ?? ''} onChange={(e) => setEmployeeId(Number(e.target.value))}>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.weekly_minutes === null ? t('{name} (no account)', { name: e.name }) : e.name}
              </option>
            ))}
          </select>
        )}
        {account && <span className="toolbar__count mono">{account.start ? t('ACCOUNT SINCE {start} · AS OF {as_of}', { start: fmtDate(account.start), as_of: fmtDate(account.as_of) }) : t('NO FLEXITIME ACCOUNT — A MANAGER SETS THE WEEKLY HOURS UNDER EMPLOYEES → WORK TIME')}</span>}
      </div>

      {employeeId === null && !canManage && <div className="lockbar mono">{t('NO EMPLOYEE RECORD CARRIES YOUR LOGIN — ASK A MANAGER TO ADD YOUR EMAIL TO ONE.')}</div>}

      {account?.start && (
        <div className="stat-row">
          <div className="stat stat--total">
            <div className="stat__label mono">{t('BALANCE')}</div>
            <div className={`stat__value ${tone(account.balance)}`}>{fmtSignedHm(account.balance)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('OVERTIME (ABOVE CAP)')}</div>
            <div className="stat__value">{fmtHm(account.over_cap)}</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">{t('CAP · FLOOR')}</div>
            <div className="stat__value">
              {account.cap === null ? '—' : fmtSignedHm(account.cap)} · {account.floor === null ? '—' : fmtSignedHm(account.floor)}
            </div>
          </div>
          {account.under_floor > 0 && (
            <div className="stat">
              <div className="stat__label mono">{t('BELOW FLOOR BY')}</div>
              <div className="stat__value qty-neg">{fmtHm(account.under_floor)}</div>
            </div>
          )}
        </div>
      )}

      {account?.start && (
        <>
          <div className="section-title mono">{t('MONTHS')}</div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('Month')}</th>
                  <th className="table__num">{t('Due{#hours}')}</th>
                  <th className="table__num">{t('Worked')}</th>
                  <th className="table__num">{t('Difference')}</th>
                  <th className="table__num">{t('Booked')}</th>
                  <th className="table__num">{t('Paid out')}</th>
                  <th className="table__num">{t('Balance')}</th>
                </tr>
              </thead>
              <tbody>
                {[...account.months].reverse().map((m) => (
                  <tr key={m.month} className={m.month === month ? 'is-selected' : ''}>
                    <td>
                      <button type="button" className="linklike mono" onClick={() => setMonth(m.month)}>
                        {fmtMonth(m.month)}
                      </button>
                    </td>
                    <td className="table__num mono">{fmtHm(m.due)}</td>
                    <td className="table__num mono">{fmtHm(m.worked)}</td>
                    <td className={`table__num mono ${tone(m.diff)}`}>{fmtSignedHm(m.diff)}</td>
                    <td className="table__num mono">{m.booked === 0 ? '' : fmtSignedHm(m.booked)}</td>
                    <td className="table__num mono">{m.paid_out === 0 ? '' : fmtHm(m.paid_out)}</td>
                    <td className={`table__num mono ${tone(m.balance_end)}`}>{fmtSignedHm(m.balance_end)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="section-title mono">
            {t('DAYS')} ·{' '}
            <button type="button" className="rowbtn mono" onClick={() => setMonth(shiftMonth(month, -1))}>
              ←
            </button>{' '}
            {fmtMonth(month)}{' '}
            <button type="button" className="rowbtn mono" onClick={() => setMonth(shiftMonth(month, 1))}>
              →
            </button>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('Day')}</th>
                  <th>{t('Absence / holiday')}</th>
                  <th className="table__num">{t('Target')}</th>
                  <th className="table__num">{t('Due{#hours}')}</th>
                  <th className="table__num">{t('Worked')}</th>
                  <th className="table__num">{t('Difference')}</th>
                </tr>
              </thead>
              <tbody>
                {days.map((d) => {
                  // Days still ahead show what they will ask for, not a shortfall.
                  const ahead = account !== null && d.date > account.as_of;
                  return (
                  <tr key={d.date} className={(d.target === 0 && d.worked === 0) || ahead ? 'is-off' : ''}>
                    <td className="mono">
                      {WEEKDAY[d.weekday]} {d.date.slice(8)}
                    </td>
                    <td>
                      {d.holiday}
                      {d.absence && `${LEAVE_LABEL[d.absence]}${d.absence_half ? ' (½)' : ''}`}
                      {!d.tracked && <span className="table__id"> {t('not counted')}</span>}
                    </td>
                    <td className="table__num mono">{d.target ? fmtHm(d.target) : ''}</td>
                    <td className="table__num mono">{d.tracked && d.target > 0 ? fmtHm(d.due) : ''}</td>
                    <td className={`table__num mono ${d.over_max ? 'qty-neg' : ''}`} title={d.over_max ? t('More than the daily maximum in the settings') : undefined}>
                      {d.worked ? fmtHm(d.worked) : ''}
                      {d.over_max && ' ⚠'}
                    </td>
                    <td className={`table__num mono ${tone(d.diff)}`}>{d.tracked && !ahead && (d.due || d.worked) ? fmtSignedHm(d.diff) : ''}</td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="section-title mono">{t('BOOKINGS')}</div>
          {employeeId !== null && (
            <Can level="manage">
              <BookingForm busy={busy} onSubmit={(values) => run(() => api.addFlexEntry(employeeId, values))} />
            </Can>
          )}
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {entries.length === 0 && (
                  <tr>
                    <td className="table__empty mono" colSpan={5}>
                      {t('NOTHING BOOKED — THE BALANCE IS THE DAYS ALONE')}
                    </td>
                  </tr>
                )}
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td className="mono table__id">{fmtDate(e.effective_date)}</td>
                    <td>{KIND_LABEL[e.kind]}</td>
                    <td className={`table__num mono ${tone(e.minutes)}`}>{fmtSignedHm(e.minutes)}</td>
                    <td className="cell-note">{e.note}</td>
                    <td className="table__id">{e.actor}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {canManage && (
        <>
          <div className="section-title mono">{t('TEAM · AS OF TODAY')}</div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('Person')}</th>
                  <th className="table__num">{t('Balance')}</th>
                  <th className="table__num">{t('Overtime')}</th>
                  <th className="table__num">{t('Below floor')}</th>
                  <th className="table__num">{t('Days over max (month)')}</th>
                </tr>
              </thead>
              <tbody>
                {overview.length === 0 && (
                  <tr>
                    <td className="table__empty mono" colSpan={5}>
                      {t('NOBODY HAS A FLEXITIME ACCOUNT YET')}
                    </td>
                  </tr>
                )}
                {overview.map((r) => (
                  <tr key={r.employee_id}>
                    <td>
                      <button type="button" className="linklike" onClick={() => setEmployeeId(r.employee_id)}>
                        {r.employee_name}
                      </button>
                      {r.left_on && <span className="table__id"> {t('· last day {left_on}', { left_on: fmtDate(r.left_on) })}</span>}
                    </td>
                    <td className={`table__num mono ${tone(r.balance)}`}>{fmtSignedHm(r.balance)}</td>
                    <td className="table__num mono">{r.over_cap ? fmtHm(r.over_cap) : ''}</td>
                    <td className="table__num mono qty-neg">{r.under_floor ? fmtHm(r.under_floor) : ''}</td>
                    <td className="table__num mono">{r.days_over_max || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <FlexRules onError={handle} onSaved={() => void load()} />
        </>
      )}
    </div>
  );
}

function BookingForm({ busy, onSubmit }: { busy: boolean; onSubmit: (values: Record<string, unknown>) => Promise<void> }) {
  const [kind, setKind] = useState<FlexKind>('payout');
  const [hours, setHours] = useState('');
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState('');

  function submit(event: FormEvent) {
    event.preventDefault();
    const minutes = parseHours(hours);
    if (minutes === null || minutes === 0) {
      setProblem(t('Hours as e.g. 2,5 or 2:30 (negative only for an opening balance or a correction)'));
      return;
    }
    setProblem('');
    void onSubmit({ kind, minutes, effective_date: date || undefined, note: note || null }).then(() => {
      setHours('');
      setNote('');
    });
  }

  return (
    <form className="editbar" onSubmit={submit}>
      <select aria-label={t('Kind of entry')} className="field__input field__input--narrow" value={kind} onChange={(e) => setKind(e.target.value as FlexKind)}>
        {(Object.keys(KIND_LABEL) as FlexKind[]).map((k) => (
          <option key={k} value={k}>
            {KIND_LABEL[k]}
          </option>
        ))}
      </select>
      <input aria-label={kind === 'payout' ? t('Hours paid') : t('Hours, plus or minus')} className="field__input field__input--narrow" placeholder={kind === 'payout' ? t('Hours paid, e.g. 8') : t('Hours ±, e.g. -2:30')} value={hours} onChange={(e) => setHours(e.target.value)} />
      <input aria-label={t('Effective on — empty: today')} className="field__input field__input--narrow" type="date" value={date} title={t('Effective on — empty: today')} onChange={(e) => setDate(e.target.value)} />
      <input aria-label={kind === 'adjustment' ? t('Why (required)') : t('Note (optional)')} className="field__input" placeholder={kind === 'adjustment' ? t('Why (required)') : t('Note (optional)')} value={note} onChange={(e) => setNote(e.target.value)} />
      <button className="btn btn--primary" type="submit" disabled={busy || hours.trim() === ''}>
        {t('BOOK →')}
      </button>
      {problem && <span className="receive-bar__hint mono qty-neg">{problem}</span>}
    </form>
  );
}

/** The cap, floor and daily maximum — from the flexitime agreement, entered by the office. */
function FlexRules({ onError, onSaved }: { onError: (err: unknown) => void; onSaved: () => void }) {
  const [settings, setSettings] = useState<LeaveSettings | null>(null);
  const [cap, setCap] = useState('');
  const [floor, setFloor] = useState('');
  const [dailyMax, setDailyMax] = useState('');

  const load = useCallback(async () => {
    try {
      const s = (await api.leaveSettings()).settings;
      setSettings(s);
      setCap(s.flex_cap_minutes === null ? '' : fmtHm(s.flex_cap_minutes));
      setFloor(s.flex_floor_minutes === null ? '' : `-${fmtHm(-s.flex_floor_minutes)}`);
      setDailyMax(fmtHm(s.daily_max_minutes));
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!settings) return;
    const capMinutes = cap.trim() === '' ? null : parseHours(cap);
    const floorMinutes = floor.trim() === '' ? null : parseHours(floor.trim().startsWith('-') ? floor : `-${floor.trim()}`);
    const max = parseHours(dailyMax);
    if ((cap.trim() !== '' && capMinutes === null) || (floor.trim() !== '' && floorMinutes === null) || max === null) {
      onError(new Error(t('Hours as e.g. 40, 38,5 or 10:30')));
      return;
    }
    try {
      await api.saveLeaveSettings({ ...settings, flex_cap_minutes: capMinutes, flex_floor_minutes: floorMinutes, daily_max_minutes: max });
      await load();
      onSaved();
    } catch (err) {
      onError(err);
    }
  }

  if (!settings) return null;
  return (
    <>
      <div className="section-title mono">{t('FLEXITIME RULES')}</div>
      <div className="editbar">
        <label className="field">
          <span className="field__label mono">{t('CAP — ABOVE IS OVERTIME')}</span>
          <input className="field__input field__input--narrow" placeholder={t('e.g. 40 — empty: none')} value={cap} onChange={(e) => setCap(e.target.value)} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('FLOOR')}</span>
          <input className="field__input field__input--narrow" placeholder={t('e.g. -20 — empty: none')} value={floor} onChange={(e) => setFloor(e.target.value)} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('DAILY MAXIMUM')}</span>
          <input className="field__input field__input--narrow" placeholder={t('e.g. 10')} value={dailyMax} onChange={(e) => setDailyMax(e.target.value)} />
        </label>
        <button className="btn btn--primary" onClick={() => void save()}>
          {t('SAVE RULES')}
        </button>
      </div>
    </>
  );
}
