import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { centsToInput, parseEurToCents } from '../numbers';
import type { FieldDef, ResourceDef } from '../../shared/resources';
import { api, ApiError, exportUrl, type Row } from '../api';
import { RecordForm } from './RecordForm';
import { Can } from '../access';
import { said, t, tn } from '../i18n';
import { labelInText, labelOf, optionText, yesNo } from '../resource-texts';
import { fmtDate } from '../when';

interface Props {
  resource: ResourceDef;
  onAuthLost: () => void;
}

type SortDir = 'asc' | 'desc';

const PAGE_SIZE = 25;

function formatCell(field: FieldDef, value: string | number | null): string {
  if (value === null || value === undefined || value === '') return '—';
  if (field.type === 'boolean') return yesNo(value);
  if (field.type === 'date') return fmtDate(String(value));
  if (field.type === 'select') return optionText(String(value));
  if (field.type === 'money' && typeof value === 'number') return centsToInput(value);
  if (field.type === 'number' && typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  return String(value);
}

export function ResourceView({ resource, onAuthLost }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  // What the list is actually filtered by: the search box, 300 ms after the
  // last keystroke, so typing a name is one request rather than one per letter.
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [sort, setSort] = useState('id');
  const [dir, setDir] = useState<SortDir>('asc');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const tableFields = useMemo(() => resource.fields.filter((f) => !f.hideInTable), [resource]);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const queryParams = useCallback(
    (paged: boolean): URLSearchParams => {
      const params = new URLSearchParams();
      if (query) params.set('search', query);
      for (const [field, value] of Object.entries(filters)) {
        if (value === '') continue;
        // Typed the way the column shows it, asked in cents; what is no amount matches nothing.
        const money = resource.fields.some((f) => f.name === field && f.type === 'money');
        params.set(`f_${field}`, money ? String(parseEurToCents(value)) : value);
      }
      params.set('sort', sort);
      params.set('dir', dir);
      if (paged) {
        params.set('limit', String(PAGE_SIZE));
        params.set('offset', String((page - 1) * PAGE_SIZE));
      }
      return params;
    },
    [resource.fields, query, filters, sort, dir, page],
  );

  const load = useCallback(async () => {
    // A slow answer for page 1 must not land on top of the page 2 the person
    // has already moved to: the older request is cancelled, not raced.
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    try {
      const data = await api.list(resource.name, queryParams(true), controller.signal);
      // The last row of the last page was deleted: go to the page that is last now.
      const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
      if (page > pages) {
        setPage(pages);
        return;
      }
      setRows(data.rows);
      setTotal(data.total);
      setError('');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    } finally {
      if (inFlight.current === controller) setLoading(false);
    }
  }, [resource.name, queryParams, page, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  function resetAndReload() {
    setSelected(new Set());
    void load();
  }

  function toggleSort(field: string) {
    if (sort === field) setDir(dir === 'asc' ? 'desc' : 'asc');
    else {
      setSort(field);
      setDir('asc');
    }
    setPage(1);
  }

  function setFilter(field: string, value: string) {
    setFilters((prev) => ({ ...prev, [field]: value }));
    setPage(1);
  }

  function toggleRow(id: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((prev) =>
      prev.size === rows.length ? new Set<number>() : new Set(rows.map((r) => r.id)),
    );
  }

  async function guarded(action: () => Promise<unknown>) {
    try {
      await action();
      resetAndReload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Action failed'));
    }
  }

  const hasActiveFilters = search !== '' || Object.values(filters).some((v) => v !== '');

  return (
    <section className="resource">
      <header className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('RESOURCE · {name}', { name: labelOf(resource).toUpperCase() })}</div>
          <h1 className="resource__title">{labelOf(resource)}</h1>
          {resource.description && <p className="resource__desc">{said(resource.description)}</p>}
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={exportUrl(resource.name, queryParams(false))} download>
            {t('EXPORT CSV ↓')}
          </a>
          <Can>
            <button className="btn btn--primary" onClick={() => setEditing('new')}>
              {t('+ NEW RECORD')}
            </button>
          </Can>
        </div>
      </header>

      <div className="toolbar">
        <input aria-label={t('Search {label}', { label: labelInText(resource) })}
          className="toolbar__search field__input"
          placeholder={t('Search {label}…', { label: labelInText(resource) })}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {hasActiveFilters && (
          <button
            className="toolbar__clear mono"
            onClick={() => {
              setSearch('');
              setQuery('');
              setFilters({});
              setPage(1);
            }}
          >
            {t('CLEAR FILTERS ×')}
          </button>
        )}
        <div className="toolbar__count mono">
          {tn(total, '{n} ROW', '{n} ROWS')}
        </div>
      </div>

      {selected.size > 0 && (
        <div className="bulkbar">
          <span className="mono">{t('{count} SELECTED', { count: selected.size })}</span>
          <a
            className="bulkbar__btn mono"
            href={exportUrl(resource.name, new URLSearchParams({ ids: [...selected].join(',') }))}
            download
          >
            {t('EXPORT SELECTED ↓')}
          </a>
          <Can level="manage">
            <button
              className="bulkbar__btn bulkbar__btn--danger mono"
              onClick={() => {
                if (window.confirm(tn(selected.size, 'Delete {n} record? This cannot be undone.', 'Delete {n} records? This cannot be undone.'))) {
                  void guarded(() => api.bulkDelete(resource.name, [...selected]));
                }
              }}
            >
              {t('DELETE SELECTED ×')}
            </button>
          </Can>
        </div>
      )}

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="table__check">
                <input
                  type="checkbox"
                  checked={rows.length > 0 && selected.size === rows.length}
                  onChange={toggleAll}
                  aria-label={t('Select all rows')}
                />
              </th>
              <th className="mono table__sortable" onClick={() => toggleSort('id')}>
                {t('ID')} {sort === 'id' ? (dir === 'asc' ? '↑' : '↓') : ''}
              </th>
              {tableFields.map((f) => (
                <th key={f.name} className="mono table__sortable" onClick={() => toggleSort(f.name)}>
                  {labelOf(f).toUpperCase()} {sort === f.name ? (dir === 'asc' ? '↑' : '↓') : ''}
                </th>
              ))}
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
            <tr className="table__filters">
              <th />
              <th />
              {tableFields.map((f) => (
                <th key={f.name}>
                  {f.type === 'select' && f.options ? (
                    <select aria-label={t('Filter by {name}', { name: labelOf(f) })}
                      className="table__filter"
                      value={filters[f.name] ?? ''}
                      onChange={(e) => setFilter(f.name, e.target.value)}
                    >
                      <option value="">{t('all')}</option>
                      {f.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {optionText(opt)}
                        </option>
                      ))}
                    </select>
                  ) : f.type === 'boolean' ? (
                    <select aria-label={t('Filter by {name}', { name: labelOf(f) })}
                      className="table__filter"
                      value={filters[f.name] ?? ''}
                      onChange={(e) => setFilter(f.name, e.target.value)}
                    >
                      <option value="">{t('all')}</option>
                      <option value="true">{t('yes')}</option>
                      <option value="false">{t('no')}</option>
                    </select>
                  ) : (
                    <input aria-label={t('Filter by {name}', { name: labelOf(f) })}
                      className="table__filter"
                      // A day is asked for exactly: picked, not typed the way one language writes it.
                      type={f.type === 'date' ? 'date' : 'text'}
                      placeholder={t('filter')}
                      value={filters[f.name] ?? ''}
                      onChange={(e) => setFilter(f.name, e.target.value)}
                    />
                  )}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className={selected.has(row.id) ? 'is-selected' : ''}>
                <td className="table__check">
                  <input
                    type="checkbox"
                    checked={selected.has(row.id)}
                    onChange={() => toggleRow(row.id)}
                    aria-label={t('Select row {id}', { id: row.id })}
                  />
                </td>
                <td className="mono table__id">{row.id}</td>
                {tableFields.map((f) => (
                  <td key={f.name} className={f.type === 'number' || f.type === 'money' ? 'table__num' : ''}>
                    {formatCell(f, row[f.name] ?? null)}
                  </td>
                ))}
                <td className="table__rowactions">
                  <Can>
                    <button className="rowbtn mono" onClick={() => setEditing(row)}>
                      {t('EDIT')}
                    </button>
                  </Can>
                  <Can>
                    <button
                      className="rowbtn rowbtn--danger mono"
                      onClick={() => {
                        if (window.confirm(t('Delete record #{id}?', { id: row.id }))) {
                          void guarded(() => api.remove(resource.name, row.id));
                        }
                      }}
                    >
                      {t('DEL')}
                    </button>
                  </Can>
                </td>
              </tr>
            ))}
            {rows.length === 0 && !loading && (
              <tr>
                <td className="table__empty mono" colSpan={tableFields.length + 3}>
                  {hasActiveFilters ? t('NO ROWS MATCH THE CURRENT FILTERS') : t('NO ROWS')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <footer className="pager">
        <button
          className="pager__btn mono"
          disabled={page <= 1}
          onClick={() => setPage((p) => p - 1)}
        >
          {t('← PREV')}
        </button>
        <span className="pager__info mono">
          {total === 0 ? t('0 OF 0') : t('{first}–{last} OF {total}', { first: (page - 1) * PAGE_SIZE + 1, last: Math.min(page * PAGE_SIZE, total), total })}
        </span>
        <button
          className="pager__btn mono"
          disabled={page >= pageCount}
          onClick={() => setPage((p) => p + 1)}
        >
          {t('NEXT →')}
        </button>
      </footer>

      {editing && (
        <RecordForm
          resource={resource}
          record={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            resetAndReload();
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </section>
  );
}
