import { useCallback, useEffect, useRef, useState } from 'react';
import type { Report } from '../../shared/types';
import { useCan } from '../access';
import { api } from '../api';
import { Attachments, Head, makeGuard, when } from './common';
import { t, verbatim } from '../i18n';

const VISIBILITY: Record<Report['visibility'], string> = { private: t('PRIVATE'), people: t('SHARED'), all: t('EVERYONE') };

/** The archive: my reports and those shared with me, searchable. */
export function ReportsView({ open, onAuthLost }: { open: (id: number) => void; onAuthLost: () => void }) {
  const [reports, setReports] = useState<Omit<Report, 'content'>[] | null>(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const asked = ++latest.current;
    const { reports } = await api.reports(q);
    if (asked !== latest.current) return;
    setReports(reports);
  }, [q]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    const timer = setTimeout(() => void guard(async () => undefined), 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  return (
    <section>
      <Head eyebrow={t('ARCHIVE{#noun}')} title={t('Reports')} />
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="toolbar">
        <input aria-label={t('Search title and content')} className="field__input toolbar__search" placeholder={t('Search title and content')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Report')}</th>
              <th>{t('Agent')}</th>
              <th>{t('By{#author}')}</th>
              <th>{t('Visible to')}</th>
              <th>{t('Created{#report}')}</th>
            </tr>
          </thead>
          <tbody>
            {reports?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  {t('No reports.')}
                </td>
              </tr>
            )}
            {reports?.map((r) => (
              <tr key={r.id} onClick={() => open(r.id)} className="is-clickable">
                <td>
                  <button type="button" className="linklike">{r.title}</button>
                  {r.kept && <span className="mono note-cell"> · {t('KEPT')}</span>}
                </td>
                <td>{r.agent_title}</td>
                <td className="mono">{r.owner}</td>
                <td className="mono">{VISIBILITY[r.visibility]}</td>
                <td className="mono">{when(r.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * One report. Its content is shown as text, never as HTML: it was written by
 * a model from data that anyone could have typed, so it cannot be trusted to
 * be markup.
 */
export function ReportDetailView({ id, me, back, onAuthLost }: { id: number; me: string; back: () => void; onAuthLost: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.report>> | null>(null);
  const [error, setError] = useState('');
  const [people, setPeople] = useState('');
  const canManage = useCan('manage');

  const reload = useCallback(async () => setData(await api.report(id)), [id]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const report = data?.report;
  const own = report?.owner === me;

  return (
    <section>
      <button className="backlink mono" onClick={back}>
        {t('← REPORTS')}
      </button>
      <Head eyebrow={t('REPORT {id}', { id })} title={report?.title ?? '…'}>
        {report && (own || canManage) && (
          <button
            className="btn btn--ghost"
            onClick={() => {
              if (window.confirm(t('Delete the report for good?'))) void makeGuard(onAuthLost, setError)(async () => (await api.deleteReport(id), back()));
            }}
          >
            {t('DELETE')}
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {report && (
        <>
          <div className="note-cell mono">
            {report.agent_title} · {report.owner} · {when(report.created_at)} · {VISIBILITY[report.visibility]}
            {report.visibility === 'people' && ` (${report.shared_with.join(', ')})`}
          </div>
          {own && (
            <div className="toolbar">
              <button className="rowbtn mono" onClick={() => void guard(() => api.share(id, 'private'))} disabled={report.visibility === 'private'}>
                {t('PRIVATE')}
              </button>
              <input aria-label={t('E-mails, separated by commas')} className="field__input" placeholder={t('E-mails, separated by commas')} value={people} onChange={(e) => setPeople(e.target.value)} />
              <button
                className="rowbtn mono"
                disabled={people.trim() === ''}
                onClick={() =>
                  void guard(() =>
                    api.share(
                      id,
                      'people',
                      people.split(',').map((p) => p.trim()).filter(Boolean),
                    ),
                  )
                }
              >
                {t('SHARE WITH THESE')}
              </button>
              <button
                className="rowbtn mono"
                disabled={report.visibility === 'all'}
                onClick={() => {
                  if (window.confirm(t('Everyone then sees what the agent saw with your rights. Share it?'))) void guard(() => api.share(id, 'all'));
                }}
              >
                {t('SHARE WITH EVERYONE')}
              </button>
              <button className="rowbtn mono" onClick={() => void guard(() => api.keep(id, !report.kept))}>
                {report.kept ? t('STOP KEEPING') : t('KEEP')}
              </button>
            </div>
          )}
          <pre className="report">{report.content}</pre>
          <Attachments files={report.files} base={verbatim(`/api/reports/${report.id}`)} />
          {data?.previous && (data.previous.changes.added.length > 0 || data.previous.changes.removed.length > 0) && (
            <>
              <h2 className="section-title mono">{t('SINCE THE REPORT OF {date}', { date: when(data.previous.created_at) })}</h2>
              <pre className="report report--diff">
                {data.previous.changes.removed.map((l) => `− ${l}`).join('\n')}
                {data.previous.changes.removed.length > 0 && data.previous.changes.added.length > 0 ? '\n' : ''}
                {data.previous.changes.added.map((l) => `+ ${l}`).join('\n')}
              </pre>
            </>
          )}
        </>
      )}
    </section>
  );
}
