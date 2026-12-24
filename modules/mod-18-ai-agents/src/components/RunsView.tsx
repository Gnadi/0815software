import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunDetail, RunSummary } from '../../shared/types';
import { eventLabel } from '../../shared/events';
import { api } from '../api';
import { Attachments, cents, Head, makeGuard, StatusBadge, when } from './common';

const TRIGGER: Record<RunSummary['trigger'], string> = { schedule: 'Zeitplan', manual: 'Von Hand', trial: 'Probelauf', event: 'Ereignis' };

/** My runs, newest first. Only ever my own: a run carries what I could see. */
export function RunsView({ open, onAuthLost }: { open: (id: number) => void; onAuthLost: () => void }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState('');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const asked = ++latest.current;
    const r = await api.runs(offset);
    if (asked !== latest.current) return;
    setRuns(r.runs);
    setTotal(r.total);
  }, [offset]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offset]);

  return (
    <section>
      <Head eyebrow="LÄUFE" title="Läufe" />
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th>Anlass</th>
              <th>Status</th>
              <th>Gestartet</th>
              <th className="table__num">Kosten</th>
            </tr>
          </thead>
          <tbody>
            {runs?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  Noch keine Läufe.
                </td>
              </tr>
            )}
            {runs?.map((r) => (
              <tr key={r.id} onClick={() => open(r.id)} className="is-clickable">
                <td className="table__id mono">{r.id}</td>
                <td><button type="button" className="linklike">{r.agent_title}</button></td>
                <td className="mono">{TRIGGER[r.trigger]}</td>
                <td>
                  <StatusBadge status={r.status} />
                </td>
                <td className="mono">{when(r.created_at)}</td>
                <td className="table__num mono">{cents(r.cost_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > 50 && (
        <div className="pager mono">
          <button className="pager__btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>
            ←
          </button>
          <span className="pager__info">
            {offset + 1}–{Math.min(total, offset + 50)} / {total}
          </span>
          <button className="pager__btn" disabled={offset + 50 >= total} onClick={() => setOffset(offset + 50)}>
            →
          </button>
        </div>
      )}
    </section>
  );
}

/** One run, step by step: what the model was asked, what each action answered, what it cost. */
export function RunDetailView({ id, back, openReport, onAuthLost }: { id: number; back: () => void; openReport: (id: number) => void; onAuthLost: () => void }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState('');

  const reload = useCallback(async () => setRun((await api.run(id)).run), [id]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // A run in progress is watched until it ends.
  useEffect(() => {
    if (!run || (run.status !== 'queued' && run.status !== 'running')) return;
    const timer = setTimeout(() => void reload().catch(() => undefined), 1500);
    return () => clearTimeout(timer);
  }, [run, reload]);

  return (
    <section>
      <button className="backlink mono" onClick={back}>
        ← LÄUFE
      </button>
      <Head eyebrow={`LAUF ${id}`} title={run?.agent_title ?? '…'}>
        {run?.status === 'paused' && (
          <button className="btn btn--primary" onClick={() => void guard(() => api.resumeRun(id))}>
            FORTSETZEN
          </button>
        )}
        {run && (run.status === 'queued' || run.status === 'running' || run.status === 'paused') && (
          <button className="btn btn--ghost" onClick={() => void guard(() => api.cancelRun(id))}>
            ABBRECHEN
          </button>
        )}
        {run?.report_id && (
          <button className="btn btn--primary" onClick={() => openReport(run.report_id!)}>
            BERICHT ÖFFNEN
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {run && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">STATUS</div>
              <div className="stat__value">
                <StatusBadge status={run.status} />
              </div>
            </div>
            <div className="stat">
              <div className="stat__label mono">ANLASS</div>
              <div className="stat__value">{TRIGGER[run.trigger]}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">VERSION</div>
              <div className="stat__value">{run.version}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">KOSTEN</div>
              <div className="stat__value">{cents(run.cost_cents)}</div>
            </div>
          </div>
          {run.reason && <div className="resource__error mono" role="alert">{run.reason}</div>}
          {run.cause && (
            <p className="field__hint">
              Gestartet durch {eventLabel(run.cause.module, run.cause.action)} — Datensatz <span className="mono">{run.cause.resource}</span>, {when(run.cause.at)}
            </p>
          )}
          <Attachments files={run.files} base={`/api/runs/${run.id}`} />
          <h2 className="section-title mono">SCHRITTE</h2>
          {run.steps.length === 0 && <div className="table__empty">Noch keine Schritte.</div>}
          {run.steps.map((s) => (
            <details key={s.seq} className="step">
              <summary className="mono">
                {s.seq}. {s.kind === 'model' ? 'MODELL' : 'AKTION'} · {s.name} · {s.prompt_tokens + s.completion_tokens} Tokens · {when(s.at)}
              </summary>
              {s.input === null && s.output === null ? (
                <p className="note-cell">Inhalt nach Ablauf der Aufbewahrungsfrist gelöscht.</p>
              ) : (
                <>
                  <pre className="step__body">{s.input}</pre>
                  <pre className="step__body">{s.output}</pre>
                </>
              )}
            </details>
          ))}
        </>
      )}
    </section>
  );
}
