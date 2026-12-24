import { useCallback, useEffect, useRef, useState } from 'react';
import type { Report } from '../../shared/types';
import { useCan } from '../access';
import { api } from '../api';
import { Attachments, Head, makeGuard, when } from './common';

const VISIBILITY: Record<Report['visibility'], string> = { private: 'PRIVAT', people: 'GETEILT', all: 'ALLE' };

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
      <Head eyebrow="ARCHIV" title="Berichte" />
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="toolbar">
        <input aria-label="Suchen in Titel und Inhalt" className="field__input toolbar__search" placeholder="Suchen in Titel und Inhalt" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Bericht</th>
              <th>Agent</th>
              <th>Von</th>
              <th>Sichtbar</th>
              <th>Erstellt</th>
            </tr>
          </thead>
          <tbody>
            {reports?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  Keine Berichte.
                </td>
              </tr>
            )}
            {reports?.map((r) => (
              <tr key={r.id} onClick={() => open(r.id)} className="is-clickable">
                <td>
                  <button type="button" className="linklike">{r.title}</button>
                  {r.kept && <span className="mono note-cell"> · BEHALTEN</span>}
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
        ← BERICHTE
      </button>
      <Head eyebrow={`BERICHT ${id}`} title={report?.title ?? '…'}>
        {report && (own || canManage) && (
          <button
            className="btn btn--ghost"
            onClick={() => {
              if (window.confirm('Bericht endgültig löschen?')) void makeGuard(onAuthLost, setError)(async () => (await api.deleteReport(id), back()));
            }}
          >
            LÖSCHEN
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
                PRIVAT
              </button>
              <input aria-label="E-Mails, mit Komma getrennt" className="field__input" placeholder="E-Mails, mit Komma getrennt" value={people} onChange={(e) => setPeople(e.target.value)} />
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
                MIT DIESEN TEILEN
              </button>
              <button
                className="rowbtn mono"
                disabled={report.visibility === 'all'}
                onClick={() => {
                  if (window.confirm('Alle sehen dann, was der Agent mit deinen Rechten gesehen hat. Teilen?')) void guard(() => api.share(id, 'all'));
                }}
              >
                MIT ALLEN TEILEN
              </button>
              <button className="rowbtn mono" onClick={() => void guard(() => api.keep(id, !report.kept))}>
                {report.kept ? 'NICHT MEHR BEHALTEN' : 'BEHALTEN'}
              </button>
            </div>
          )}
          <pre className="report">{report.content}</pre>
          <Attachments files={report.files} base={`/api/reports/${report.id}`} />
          {data?.previous && (data.previous.changes.added.length > 0 || data.previous.changes.removed.length > 0) && (
            <>
              <h2 className="section-title mono">SEIT DEM BERICHT VOM {when(data.previous.created_at)}</h2>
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
