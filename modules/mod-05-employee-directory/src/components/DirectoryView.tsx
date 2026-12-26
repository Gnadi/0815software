import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DepartmentRow, EmployeeRow } from '../../shared/types';
import { api, ApiError, exportCsvUrl } from '../api';
import { fmtDate } from '../format';
import { EmployeeModal } from './EmployeeModal';
import { Can } from '../access';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

const STATUS_FILTERS = [
  { value: 'active', label: 'ACTIVE' },
  { value: 'offboarded', label: 'OFFBOARDED' },
  { value: '', label: 'ALL' },
];

export function DirectoryView({ onOpen, onAuthLost }: Props) {
  const [departments, setDepartments] = useState<DepartmentRow[]>([]);
  const [locations, setLocations] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [department, setDepartment] = useState('');
  const [location, setLocation] = useState('');
  const [status, setStatus] = useState('active');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (query) p.set('search', query);
    if (department) p.set('department', department);
    if (location) p.set('location', location);
    if (status) p.set('status', status);
    return p;
  }, [query, department, location, status]);

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.employees(params, page, signal);
      setError('');
      return { items: data.employees, total: data.total };
    },
    [params],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Failed to load the directory');
    },
    [onAuthLost],
  );
  const { items: rows, total, offset, setOffset } = usePagedList<EmployeeRow>(fetchPage, params.toString(), onError);

  useEffect(() => {
    void (async () => {
      try {
        const [depts, locs] = await Promise.all([api.departments(), api.locations()]);
        setDepartments(depts.departments);
        setLocations(locs.locations);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
      }
    })();
  }, [onAuthLost]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">§ DIR.01 · PEOPLE</div>
          <h1 className="resource__title">Directory</h1>
          <p className="resource__desc">Who works here, what they do, and how to reach them.</p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={exportCsvUrl(params)}>
            EXPORT CSV ↓
          </a>
          <Can>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              + ADD EMPLOYEE
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label="Search name, email, or title"
          className="field__input toolbar__search"
          placeholder="Search name, email, or title…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label="Department" className="field__input toolbar__filter" value={department} onChange={(e) => setDepartment(e.target.value)}>
          <option value="">ALL DEPTS</option>
          {departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.code}
            </option>
          ))}
        </select>
        <select aria-label="Location" className="field__input toolbar__filter" value={location} onChange={(e) => setLocation(e.target.value)}>
          <option value="">ALL LOCATIONS</option>
          {locations.map((l) => (
            <option key={l} value={l}>
              {l.toUpperCase()}
            </option>
          ))}
        </select>
        <select aria-label="Status" className="field__input toolbar__filter" value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUS_FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{rows ? `${total} PEOPLE` : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">NAME</th>
              <th className="mono">TITLE</th>
              <th className="mono">DEPT</th>
              <th className="mono">MANAGER</th>
              <th className="mono">LOCATION</th>
              <th className="mono">STARTED</th>
              <th className="mono">REPORTS</th>
              <th className="mono">STATUS</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((emp) => (
              <tr key={emp.id} className={emp.status === 'offboarded' ? 'is-offboarded' : ''}>
                <td>
                  <button className="linklike" onClick={() => onOpen(emp.id)}>
                    {emp.name}
                  </button>
                </td>
                <td>{emp.job_title}</td>
                <td>
                  <span className="badge badge--dept mono">{emp.department_code}</span>
                </td>
                <td>
                  {emp.manager_name ?? '—'}
                  {emp.status === 'active' && emp.manager_status === 'offboarded' && <span className="table__id mono"> · LEFT</span>}
                </td>
                <td>{emp.location ?? '—'}</td>
                <td className="mono table__id">{fmtDate(emp.start_date)}</td>
                <td className="mono table__id">{emp.direct_reports > 0 ? emp.direct_reports : '—'}</td>
                <td>
                  <span className={`badge badge--${emp.status} mono`}>{emp.status.toUpperCase()}</span>
                  {emp.status === 'active' && emp.last_day && <span className="table__until mono">until <span>{fmtDate(emp.last_day)}</span></span>}
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={8}>
                  NO EMPLOYEES MATCH
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} total={total} onChange={setOffset} />

      {creating && (
        <EmployeeModal
          initial={null}
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            setCreating(false);
            onOpen(id);
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}
