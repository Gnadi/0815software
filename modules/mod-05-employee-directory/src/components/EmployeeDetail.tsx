import { useCallback, useEffect, useState } from 'react';
import type { EmployeeDetail } from '../../shared/types';
import { api, ApiError } from '../api';
import { EMPLOYEE_STATUS, fmtDate } from '../format';
import { EmployeeModal } from './EmployeeModal';
import { LastDayModal, LastDayPanel } from './LastDay';
import { PrivateDataPanel } from './PrivateDataPanel';
import { Can } from '../access';
import { t, tn } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function EmployeeDetailView({ id, onBack, onOpen, onAuthLost }: Props) {
  const [employee, setEmployee] = useState<EmployeeDetail | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setEmployee(await api.employeeDetail(id));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load employee'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await load();
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Action failed'));
    } finally {
      setBusy(false);
    }
  }

  if (!employee) {
    return (
      <div>
        <button className="backlink mono" onClick={onBack}>
          {t('← DIRECTORY')}
        </button>
        {error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>}
      </div>
    );
  }

  const offboarded = employee.status === 'offboarded';
  const erased = employee.email.endsWith('@erased.invalid');
  const unheard = employee.leaving?.tells_time_tracking && employee.leaving.time_tracking !== null && employee.leaving.time_tracking.state !== 'told';

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← DIRECTORY')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">
            {t('EMPLOYEE #{id} · {department_code}', { id: employee.id, department_code: employee.department_code })}
          </div>
          <h1 className="resource__title">{employee.name}</h1>
          <p className="resource__desc">
            {employee.job_title} · {employee.department_name}
          </p>
        </div>
        <div className="resource__actions">
          {!erased && (
            <Can>
              <button className="btn btn--ghost" onClick={() => setEditing(true)}>
                {t('EDIT')}
              </button>
            </Can>
          )}
          {offboarded && !erased && (
            <Can level="manage">
              <button
                className="btn btn--ghost"
                onClick={() => {
                  const { name, id } = employee;
                  const question = t('Erase {name} from the directory for good? Name, address, contact and private data go; the record stays as "Former employee {id}". Time records, expenses and backups are not touched by this.', { name, id });
                  if (window.confirm(unheard ? `${question} ${t('Time tracking has not taken their last day, and cannot be told any more after this.')}` : question)) {
                    void run(() => api.erase(employee.id));
                  }
                }}
              >
                {t('ERASE PERSON')}
              </button>
            </Can>
          )}
          {!erased && (
            <Can level="manage">
              <button className="btn btn--ghost" onClick={() => setLeaving(true)}>
                {employee.last_day === null ? t('OFFBOARD') : t('CHANGE LAST DAY')}
              </button>
              {employee.last_day !== null && (
                <button
                  className={`btn ${offboarded ? 'btn--primary' : 'btn--ghost'}`}
                  disabled={busy}
                  onClick={() => {
                    if (offboarded || window.confirm(t('{name} stays after all? The last day, {last_day}, is taken back.', { name: employee.name, last_day: fmtDate(employee.last_day) }))) {
                      void run(() => api.reactivate(employee.id));
                    }
                  }}
                >
                  {offboarded ? t('REACTIVATE') : t('THEY STAY')}
                </button>
              )}
            </Can>
          )}
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {offboarded && (
        <div className="resource__error mono" role="alert">
          {t('OFFBOARDED · LAST DAY {last_day} · RECORD KEPT FOR HISTORY · NOT ON THE ORG CHART', { last_day: fmtDate(employee.last_day) })}
        </div>
      )}
      {!offboarded && employee.last_day !== null && (
        <div className="notice mono" role="status">
          {t('LEAVES · LAST DAY {last_day} · ACTIVE UNTIL THEN', { last_day: fmtDate(employee.last_day) })}
        </div>
      )}
      {employee.last_day !== null && employee.direct_reports > 0 && (
        <div className="resource__error mono" role="alert">
          {offboarded
            ? tn(employee.direct_reports, '{n} PERSON STILL REPORTS TO THEM — NAME ANOTHER MANAGER', '{n} PEOPLE STILL REPORT TO THEM — NAME ANOTHER MANAGER')
            : tn(employee.direct_reports, '{n} PERSON STILL REPORTS TO THEM — NAME ANOTHER MANAGER BEFORE THEN', '{n} PEOPLE STILL REPORT TO THEM — NAME ANOTHER MANAGER BEFORE THEN')}
        </div>
      )}

      <div className="section-title mono">{t('CONTACT CARD')}</div>
      <div className="card-grid">
        <div className="stat">
          <div className="stat__label mono">{t('EMAIL')}</div>
          <div className="stat__text">
            <a className="linklike" href={`mailto:${employee.email}`}>
              {employee.email}
            </a>
          </div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('PHONE')}</div>
          <div className="stat__text">{employee.phone ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('LOCATION / OFFICE')}</div>
          <div className="stat__text">{employee.location ?? '—'}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('START DATE')}</div>
          <div className="stat__text mono">{fmtDate(employee.start_date)}</div>
        </div>
      </div>

      <LastDayPanel employee={employee} busy={busy} onTell={() => void run(() => api.tellTimeTracking(employee.id))} />

      <Can>
        <PrivateDataPanel employeeId={employee.id} offboarded={offboarded} onError={(err) => setError(err instanceof Error ? err.message : t('Request failed'))} />
      </Can>

      <div className="section-title mono">{t('REPORTS TO (UP TO ROOT)')}</div>
      {employee.manager_chain.length === 0 ? (
        <p className="resource__desc">{t('No manager — this employee is an org chart root.')}</p>
      ) : (
        <div className="chain">
          {employee.manager_chain.map((link, i) => (
            <span key={link.id} className="chain__item">
              {i > 0 && <span className="chain__sep mono">→</span>}
              <button className="linklike" onClick={() => onOpen(link.id)}>
                {link.name}
              </button>
              <span className="chain__title">{link.job_title}</span>
            </span>
          ))}
        </div>
      )}

      <div className="section-title mono">{t('DIRECT REPORTS ({count})', { count: employee.reports.length })}</div>
      {employee.reports.length === 0 ? (
        <p className="resource__desc">{t('No direct reports.')}</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">{t('NAME')}</th>
                <th className="mono">{t('TITLE{#job}')}</th>
                <th className="mono">{t('STATUS')}</th>
              </tr>
            </thead>
            <tbody>
              {employee.reports.map((report) => (
                <tr key={report.id}>
                  <td>
                    <button className="linklike" onClick={() => onOpen(report.id)}>
                      {report.name}
                    </button>
                  </td>
                  <td>{report.job_title}</td>
                  <td>
                    <span className={`badge badge--${report.status} mono`}>{EMPLOYEE_STATUS[report.status]}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {leaving && (
        <LastDayModal
          employee={employee}
          onClose={() => setLeaving(false)}
          onSaved={() => {
            setLeaving(false);
            void load();
          }}
          onAuthLost={onAuthLost}
        />
      )}
      {editing && (
        <EmployeeModal
          initial={employee}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void load();
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}
