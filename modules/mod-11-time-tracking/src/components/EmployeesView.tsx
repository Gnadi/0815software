import { useCallback, useEffect, useRef, useState } from 'react';
import type { Employee, LeaveEntitlement } from '../../shared/types';
import { api, ApiError } from '../api';
import { useBusy } from '../busy';
import { Can } from '../access';
import { fmtDays, fmtHm } from '../format';
import { parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { fmtWorkDays, WorkSchedulePanel } from './WorkSchedulePanel';
import { fmtDate } from '../when';
import { t, tn } from '../i18n';

const KIND_LABEL: Record<LeaveEntitlement['kind'], string> = { allowance: t('ALLOWANCE'), carryover: t('CARRYOVER'), adjustment: t('ADJUSTMENT') };

interface Props {
  onAuthLost: () => void;
}

export function EmployeesView({ onAuthLost }: Props) {
  const [employees, setEmployees] = useState<Employee[] | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [leftOn, setLeftOn] = useState('');
  const [ledgerFor, setLedgerFor] = useState<Employee | null>(null);
  const [scheduleFor, setScheduleFor] = useState<Employee | null>(null);
  const [editing, setEditing] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const { employees: list } = await api.employees();
      setEmployees(list);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  const { busy, once } = useBusy();

  async function save() {
    setError('');
    try {
      const values = { name, email: email || null };
      if (editing) await api.updateEmployee(editing, { ...values, left_on: leftOn || null });
      else await api.createEmployee(values);
      setName('');
      setEmail('');
      setLeftOn('');
      setEditing(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to save'));
    }
  }

  async function erase(emp: Employee) {
    if (!confirm(t('Erase {name} for good? Name, address, notes, receipts and bank account go; hours and amounts stay under "Former employee {id}".', { name: emp.name, id: emp.id }))) return;
    setError('');
    try {
      await api.eraseEmployee(emp.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to erase'));
    }
  }

  async function remove(emp: Employee) {
    if (!confirm(t('Delete {name}?', { name: emp.name }))) return;
    setError('');
    try {
      await api.deleteEmployee(emp.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to delete'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.05 · PEOPLE')}</div>
          <h1 className="resource__title">{t('Employees')}</h1>
          <p className="resource__desc">
            {t('The people who log time and take leave. A person whose login email is on their record records their own time and absences; managers keep the list, each person\'s working time (which also opens their flexitime account) and vacation entitlements.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <Can level="manage">
        <div className="editbar">
          <input aria-label={t('Full name')}
            className="field__input"
            placeholder={t('Full name')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input aria-label={t('Email (optional)')}
            className="field__input"
            placeholder={t('email@example.com (optional)')}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          {editing && (
            <label className="field__label" title={t('The flexitime account, reminders and leave end with this day')}>
              {t('Last day')}{' '}
              <input className="field__input field__input--narrow" type="date" value={leftOn} onChange={(e) => setLeftOn(e.target.value)} />
            </label>
          )}
          <button className="btn btn--primary" onClick={() => void once(save)} disabled={!name.trim() || busy}>
            {editing ? t('SAVE') : t('ADD')}
          </button>
          {editing && (
            <button
              className="btn btn--ghost"
              onClick={() => {
                setEditing(null);
                setName('');
                setEmail('');
                setLeftOn('');
              }}
            >
              {t('CANCEL')}
            </button>
          )}
        </div>
      </Can>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('Email')}</th>
              <th>{t('Works')}</th>
              <th>{t('Entries')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {employees?.map((emp) => (
              <tr key={emp.id}>
                <td>
                  {emp.name}
                  {emp.left_on && <span className="table__id"> {t('· last day {left_on}', { left_on: fmtDate(emp.left_on) })}</span>}
                </td>
                <td className="mono">{emp.email ?? '—'}</td>
                <td className="mono cell-wrap">
                  {fmtWorkDays(emp.work_days)}
                  {emp.weekly_minutes !== null && <span className="table__id"> {t('· {hours} h/wk', { hours: fmtHm(emp.weekly_minutes) })}</span>}
                </td>
                <td className="mono">{emp.entry_count}</td>
                <td>
                  <div className="table__rowactions">
                    <Can level="manage">
                      <button
                        className="rowbtn"
                        onClick={() => {
                          setEditing(emp.id);
                          setName(emp.name);
                          setEmail(emp.email ?? '');
                          setLeftOn(emp.left_on ?? '');
                        }}
                      >
                        {t('EDIT')}
                      </button>
                    </Can>
                    <button className="rowbtn" onClick={() => setScheduleFor(scheduleFor?.id === emp.id ? null : emp)}>
                      {t('WORK TIME')}
                    </button>
                    <button className="rowbtn" onClick={() => setLedgerFor(ledgerFor?.id === emp.id ? null : emp)}>
                      {t('VACATION')}
                    </button>
                    <Can level="manage">
                      <button
                        className="rowbtn rowbtn--danger"
                        onClick={() => void remove(emp)}
                        disabled={emp.entry_count > 0}
                        title={emp.entry_count > 0 ? t('Has time entries — cannot delete') : ''}
                      >
                        {t('DELETE')}
                      </button>
                      {emp.name !== `Former employee ${emp.id}` && (
                        <button className="rowbtn rowbtn--danger" onClick={() => void erase(emp)} title={t('Art. 17 GDPR, once the retention period is over')}>
                          {t('ERASE PERSON')}
                        </button>
                      )}
                    </Can>
                  </div>
                </td>
              </tr>
            ))}
            {employees && employees.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={5}>
                  {t('NO EMPLOYEES YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {scheduleFor && <WorkSchedulePanel key={scheduleFor.id} employee={scheduleFor} onChanged={() => void load()} onError={setError} />}
      {ledgerFor && <EntitlementLedger employee={ledgerFor} onError={setError} />}
    </div>
  );
}

/**
 * The vacation account is a ledger: allowance, carry-over and corrections are
 * added, never edited, so the history of who granted what stays visible. The
 * balance on the Absences screen is derived from it.
 */
function EntitlementLedger({ employee, onError }: { employee: Employee; onError: (message: string) => void }) {
  const [year, setYear] = useState(new Date().getFullYear());
  const [rows, setRows] = useState<LeaveEntitlement[]>([]);
  const [kind, setKind] = useState<LeaveEntitlement['kind']>('allowance');
  const [days, setDays] = useState('');
  const [note, setNote] = useState('');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    const asked = ++latest.current;
    try {
      const { entitlements } = await api.entitlements(employee.id, year);
      if (asked !== latest.current) return;
      setRows(entitlements);
    } catch (err) {
      if (asked !== latest.current) return;
      onError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [employee.id, year, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function add() {
    try {
      await api.addEntitlement(employee.id, { year, kind, days: parseDecimal(days) ?? NaN, note: note || null });
      setDays('');
      setNote('');
      await load();
    } catch (err) {
      onError(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : t('Failed to save'));
    }
  }

  const total = rows.reduce((sum, r) => sum + r.days, 0);
  return (
    <>
      <div className="section-title mono">
        {t('VACATION ENTITLEMENT · {name} ·', { name: employee.name.toUpperCase() })}{' '}
        <select aria-label={t('Year')} className="field__input field__input--narrow" value={year} onChange={(e) => setYear(Number(e.target.value))}>
          {[year - 1, year, year + 1].map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>{' '}
        · {tn(total, '{n} DAY', '{n} DAYS', { n: fmtDays(total) })}
      </div>
      <Can level="manage">
        <div className="editbar">
          <select aria-label={t('Kind of entry')} className="field__input field__input--narrow" value={kind} onChange={(e) => setKind(e.target.value as LeaveEntitlement['kind'])}>
            <option value="allowance">{t('Annual allowance')}</option>
            <option value="carryover">{t('Carried over')}</option>
            <option value="adjustment">{t('Correction (±)')}</option>
          </select>
          <DecimalInput aria-label={t('Days')} signed className="field__input field__input--narrow" placeholder={t('Days, e.g. 25 or 2,5')} value={days} onText={setDays} />
          <input aria-label={t('Note (optional)')} className="field__input" placeholder={t('Note (optional)')} value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn--primary" onClick={() => void add()} disabled={days.trim() === ''}>
            {t('ADD')}
          </button>
        </div>
      </Can>
      <div className="table-wrap">
        <table className="table">
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={5}>
                  {t('NO ENTITLEMENT FOR {year} YET', { year })}
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="mono table__id">{fmtDate(r.created_at)}</td>
                <td className="mono">{KIND_LABEL[r.kind]}</td>
                <td className="mono">{r.days > 0 ? `+${fmtDays(r.days)}` : fmtDays(r.days)}</td>
                <td className="cell-note">{r.note}</td>
                <td className="table__id">{r.actor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
