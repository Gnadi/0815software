import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProposalDetail, ProposalStatus } from '../../shared/types';
import { Can, useCan } from '../access';
import { api } from '../api';
import { Head, makeGuard, when } from './common';

const STATUS: Record<ProposalStatus, string> = {
  proposed: 'Wartet',
  approved: 'Wird ausgeführt',
  rejected: 'Abgelehnt',
  executed: 'Ausgeführt',
  failed: 'Fehlgeschlagen',
  unknown: 'Ausgang unbekannt',
};

/** In the history: what happened, not where it stands. */
const EVENT: Record<ProposalStatus, string> = { proposed: 'Vorgeschlagen', approved: 'Freigegeben', rejected: 'Abgelehnt', executed: 'Ausgeführt', failed: 'Fehlgeschlagen', unknown: 'Keine Antwort erhalten' };

// The run badges' colours: waiting, under way, done, failed, stopped.
const TONE: Record<ProposalStatus, string> = { proposed: 'run-queued', approved: 'run-running', rejected: 'run-cancelled', executed: 'run-succeeded', failed: 'run-failed', unknown: 'run-paused' };

function Badge({ status }: { status: ProposalStatus }) {
  return <span className={`badge badge--${TONE[status]} mono`}>{STATUS[status]}</span>;
}

/** What my agents want to change, newest first. Only ever my own (invariant 7). */
export function ProposalsView({ open, onAuthLost }: { open: (id: number) => void; onAuthLost: () => void }) {
  const [filter, setFilter] = useState<ProposalStatus | ''>('proposed');
  const [items, setItems] = useState<ProposalDetail[] | null>(null);
  const [error, setError] = useState('');

  /** The newest request wins: a slow answer to the last choice must not land on this one. */
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const asked = ++latest.current;
    const { proposals } = await api.proposals(filter || undefined);
    if (asked !== latest.current) return;
    setItems(proposals);
  }, [filter]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  return (
    <section>
      <Head eyebrow="VORSCHLÄGE" title="Vorschläge">
        <select aria-label="Status" className="field__input" value={filter} onChange={(e) => setFilter(e.target.value as ProposalStatus | '')}>
          <option value="proposed">Wartend</option>
          <option value="">Alle</option>
          <option value="executed">Ausgeführt</option>
          <option value="failed">Fehlgeschlagen</option>
          <option value="unknown">Ausgang unbekannt</option>
          <option value="rejected">Abgelehnt</option>
        </select>
      </Head>
      <p className="field__hint">
        Was ein Agent ändern würde, tut er nicht selbst: er schlägt es vor, und erst Ihre Freigabe führt es aus — mit Ihrem Namen.
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th>Aktion</th>
              <th>Status</th>
              <th>Vorgeschlagen</th>
            </tr>
          </thead>
          <tbody>
            {items?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  Keine Vorschläge.
                </td>
              </tr>
            )}
            {items?.map((p) => (
              <tr key={p.id} onClick={() => open(p.id)} className="is-clickable">
                <td className="table__id mono">{p.id}</td>
                <td>{p.agent_title}</td>
                <td>
                  <button type="button" className="linklike">{p.title}</button> <span className="mono field__hint">{p.action}</span>
                </td>
                <td>
                  <Badge status={p.status} />
                </td>
                <td className="mono">{when(p.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/**
 * One proposal: what the agent wants, editable before approving. Approving
 * needs `edit` and carries it out at once; rejecting is open to anyone who
 * sees it — saying no never changes anything outside.
 */
export function ProposalDetailView({ id, back, openRun, onAuthLost }: { id: number; back: () => void; openRun: (id: number) => void; onAuthLost: () => void }) {
  const [p, setP] = useState<ProposalDetail | null>(null);
  const [text, setText] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const canApprove = useCan('edit');

  const reload = useCallback(async () => {
    const r = await api.proposal(id);
    setP(r.proposal);
    setText(pretty(r.proposal.final_arguments ?? r.proposal.arguments ?? {}));
    setChecked(false);
  }, [id]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const unknown = p?.status === 'unknown';

  const approve = async () => {
    let args: unknown;
    try {
      args = JSON.parse(text);
    } catch {
      setError('Die Angaben sind kein gültiges JSON.');
      return;
    }
    setBusy(true);
    await guard(() => api.approveProposal(id, args as Record<string, unknown>, unknown));
    setBusy(false);
  };

  // A failed one may be approved again, corrected; the others are decided.
  const open = p?.status === 'proposed' || p?.status === 'failed' || unknown;
  const result = [...(p?.events ?? [])].reverse().find((e) => e.type === 'executed' || e.type === 'failed' || e.type === 'unknown');

  return (
    <section>
      <button className="backlink mono" onClick={back}>
        ← VORSCHLÄGE
      </button>
      <Head eyebrow={`VORSCHLAG #${id}`} title={p?.title ?? '…'}>
        {p && (
          <button className="btn btn--ghost" onClick={() => openRun(p.run_id)}>
            Lauf #{p.run_id}
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {p && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">STATUS</div>
              <div className="stat__value">
                <Badge status={p.status} />
              </div>
            </div>
            <div className="stat">
              <div className="stat__label mono">AGENT</div>
              <div className="stat__value">{p.agent_title}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">AKTION</div>
              <div className="stat__value mono">{p.action}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">VORGESCHLAGEN</div>
              <div className="stat__value mono">{when(p.created_at)}</div>
            </div>
          </div>
          {p.reason && <div className="resource__error mono" role="alert">{p.reason}</div>}
          {result?.detail && (
            <>
              <h2 className="section-title mono">{result.type === 'executed' ? 'ERGEBNIS' : 'FEHLER'}</h2>
              <pre className="mono">{String(result.detail.result ?? result.detail.error ?? pretty(result.detail))}</pre>
            </>
          )}
          <h2 className="section-title mono">ANGABEN</h2>
          {p.arguments === null && p.final_arguments === null ? (
            <p className="field__hint">Nach der Aufbewahrungsfrist gelöscht.</p>
          ) : open && canApprove ? (
            <label className="field">
              <span className="field__label mono">Was ausgeführt wird (JSON)</span>
              <textarea className="field__input mono" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
              <span className="field__hint">Sie können die Angaben vor dem Freigeben ändern. Ausgeführt wird, was hier steht.</span>
            </label>
          ) : (
            <pre className="mono">{pretty(p.final_arguments ?? p.arguments)}</pre>
          )}
          {unknown && (
            <div className="field">
              <p>
                Die Aktion wurde abgeschickt, aber es kam keine Antwort. <strong>Sie kann trotzdem ausgeführt worden sein.</strong> Sehen Sie
                dort nach, bevor Sie sie noch einmal freigeben — sonst passiert sie vielleicht doppelt.
              </p>
              <button className="btn btn--ghost" disabled={busy} onClick={() => void guard(() => api.confirmProposal(id))}>
                Sie wurde ausgeführt
              </button>
              <Can>
                <label>
                  <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> Ich habe nachgesehen: sie wurde nicht ausgeführt.
                </label>
              </Can>
            </div>
          )}
          {open && (
            <div className="form__actions">
              <Can>
                <button className="btn btn--primary" disabled={busy || (unknown && !checked)} onClick={() => void approve()}>
                  {busy ? 'Wird ausgeführt…' : p.status === 'failed' || unknown ? 'Erneut freigeben' : 'Freigeben und ausführen'}
                </button>
              </Can>
              <>
                  <input aria-label="Grund (optional)" className="field__input" placeholder="Grund (optional)" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                  <button className="btn btn--ghost" disabled={busy} onClick={() => void guard(() => api.rejectProposal(id, reason))}>
                    Ablehnen
                  </button>
              </>
            </div>
          )}
          <h2 className="section-title mono">VERLAUF</h2>
          <ul className="mono">
            {p.events.map((e, i) => (
              <li key={i}>
                {when(e.at)} · {EVENT[e.type]} · {e.actor}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
