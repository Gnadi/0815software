import { useCallback, useState } from 'react';
import type { Report } from '../../shared/types';
import { api, ApiError, exportCsvUrl, exportXlsxUrl } from '../api';
import { Can } from '../access';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { t, tn, verbatim } from '../i18n';

interface Props {
  onOpen: (id: number) => void;
  onNew: () => void;
  onEdit: (id: number) => void;
  onAuthLost: () => void;
}

export function ReportsView({ onOpen, onNew, onEdit, onAuthLost }: Props) {
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [error, setError] = useState('');

  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.reports(query, page, signal);
      setError('');
      return { items: data.reports, total: data.total };
    },
    [query],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Failed to load reports'));
    },
    [onAuthLost],
  );
  const page = usePagedList<Report>(fetchPage, query, onError);
  const reports = page.items ?? [];
  const load = page.reload;

  async function remove(id: number) {
    if (!confirm(t('Delete this report? Its charts, schedule and run history go with it.'))) return;
    try {
      await api.deleteReport(id);
      void load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Delete failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('SAVED REPORTS')}</div>
          <h1 className="resource__title">{t('Reports')}</h1>
          <p className="resource__desc">
            {t('A report is a name and a read-only SQL SELECT over your source database. Open one to preview, pivot, chart or export it.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can level="manage">
            <button className="btn btn--primary" onClick={onNew}>
              {t('NEW REPORT +')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search reports')}
          className="field__input toolbar__search"
          placeholder={t('Search reports…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="toolbar__count mono">{tn(page.total, '{n} REPORT{#sql}', '{n} REPORTS{#sql}')}</span>
      </div>

      {reports.length === 0 ? (
        <div className="table-wrap">
          <div className="table__empty mono">{t('NO REPORTS YET')}</div>
        </div>
      ) : (
        <div className="cardlist">
          {reports.map((r) => (
            <div className="reportcard" key={r.id}>
              <div>
                <button className="reportcard__name linklike" onClick={() => onOpen(r.id)}>
                  {r.name}
                </button>
                <div className="reportcard__desc">{r.description ?? t('No description')}</div>
                {r.params.length > 0 && (
                  <div className="reportcard__desc mono">{t('PARAMETERS · {names}', { names: r.params.map((p) => `:${p.name}`).join(' ') })}</div>
                )}
              </div>
              <div className="reportcard__actions">
                <button className="rowbtn" onClick={() => onOpen(r.id)}>
                  {t('OPEN{#verb}')}
                </button>
                <Can level="manage">
                  <button className="rowbtn" onClick={() => onEdit(r.id)}>
                    {t('EDIT')}
                  </button>
                </Can>
                <a className="rowbtn" href={exportCsvUrl(r.id)}>
                  {verbatim('CSV')}
                </a>
                <a className="rowbtn" href={exportXlsxUrl(r.id)}>
                  {verbatim('EXCEL')}
                </a>
                <Can level="manage">
                  <button className="rowbtn rowbtn--danger" onClick={() => void remove(r.id)}>
                    {t('DELETE')}
                  </button>
                </Can>
              </div>
            </div>
          ))}
        </div>
      )}
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </div>
  );
}
