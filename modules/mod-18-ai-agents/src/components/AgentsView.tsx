import { useCallback, useEffect, useState } from 'react';
import type { Agent, ExecutionView } from '../../shared/types';
import { Can, useCan } from '../access';
import { api } from '../api';
import { cents, describeSchedule, Head, makeGuard, StatusBadge, when } from './common';

type Open = (to: { name: 'interview' } | { name: 'form'; agent: Agent | null } | { name: 'run'; id: number } | { name: 'report'; id: number }) => void;

/**
 * "Meine Agenten": what runs for me — my executions, with schedule, next and
 * last run and what they cost this month. Every action here is on my own
 * execution; the agents I own I may also change and publish.
 */
export function MyAgentsView({ open, onAuthLost }: { me: string; open: Open; onAuthLost: () => void }) {
  const [executions, setExecutions] = useState<ExecutionView[] | null>(null);
  const [mine, setMine] = useState<Agent[]>([]);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    const [e, a] = await Promise.all([api.executions(), api.agents('mine')]);
    setExecutions(e.executions);
    setMine(a.agents);
  }, []);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    const timer = setInterval(() => void reload().catch(() => undefined), 10_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const owned = new Map(mine.map((a) => [a.id, a]));

  return (
    <section>
      <Head eyebrow="MEINE AGENTEN" title="Meine Agenten">
        <Can level="edit">
          <button className="btn btn--primary" onClick={() => open({ name: 'interview' })}>
            NEUER AGENT
          </button>
        </Can>
      </Head>
      {error && <div className="resource__error mono">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Zeitplan</th>
              <th>Nächster Lauf</th>
              <th>Letzter Lauf</th>
              <th className="table__num">Kosten (Monat)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {executions?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  Noch keine Agenten. Leg einen an oder nimm einen aus den Firmen-Agenten.
                </td>
              </tr>
            )}
            {executions?.map((e) => {
              const agent = owned.get(e.agent_id);
              return (
                <tr key={e.id}>
                  <td>
                    {e.agent_title}
                    <div className="note-cell mono">
                      V{e.version}
                      {agent ? (agent.visibility === 'published' ? ' · VERÖFFENTLICHT' : ' · PRIVAT') : ' · AUS DEM KATALOG'}
                      {agent?.withdrawn && ' · AUS DEM KATALOG GENOMMEN'}
                      {e.paused && ' · PAUSIERT'}
                    </div>
                  </td>
                  <td className="mono">{describeSchedule(e.schedule)}</td>
                  <td className="mono">{when(e.next_run_at)}</td>
                  <td>
                    {e.last_run ? (
                      <button className="linklike" onClick={() => open({ name: 'run', id: e.last_run!.id })}>
                        <StatusBadge status={e.last_run.status} /> {when(e.last_run.created_at)}
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="table__num mono">{cents(e.cost_this_month_cents)}</td>
                  <td className="table__rowactions">
                    <button className="rowbtn mono" onClick={() => void guard(async () => open({ name: 'run', id: (await api.runNow(e.id)).run.id }))}>
                      JETZT
                    </button>
                    <button className="rowbtn mono" onClick={() => void guard(() => api.updateExecution(e.id, { paused: !e.paused }))}>
                      {e.paused ? 'FORTSETZEN' : 'PAUSE'}
                    </button>
                    {e.newer_version !== null && (
                      <button className="rowbtn mono" title="Die neue Version übernehmen" onClick={() => void guard(() => api.updateExecution(e.id, { adopt_version: true }))}>
                        V{e.newer_version} ÜBERNEHMEN
                      </button>
                    )}
                    {agent && (
                      <>
                        <button className="rowbtn mono" onClick={() => open({ name: 'form', agent })}>
                          ÄNDERN
                        </button>
                        {!agent.withdrawn && (
                          <button className="rowbtn mono" onClick={() => void guard(() => api.publish(agent.id, agent.visibility !== 'published'))}>
                            {agent.visibility === 'published' ? 'PRIVAT MACHEN' : 'VERÖFFENTLICHEN'}
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * "Firmen-Agenten": what colleagues published. Using one makes my own
 * execution — it runs with MY rights, never the publisher's. The admin
 * (`manage`) can take one out of the catalogue, saying why.
 */
export function CatalogueView({ me, onUsed, onAuthLost }: { me: string; onUsed: () => void; onAuthLost: () => void }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [using, setUsing] = useState<Set<number>>(new Set());
  const [error, setError] = useState('');
  const canManage = useCan('manage');

  const reload = useCallback(async () => {
    const [a, e] = await Promise.all([api.agents('catalogue'), api.executions()]);
    setAgents(a.agents);
    setUsing(new Set(e.executions.map((x) => x.agent_id)));
  }, []);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section>
      <Head eyebrow="KATALOG" title="Firmen-Agenten" />
      <p className="resource__desc">Agenten, die Kolleginnen und Kollegen veröffentlicht haben. Wer einen verwendet, bekommt eine eigene Ausführung — mit den eigenen Rechten und dem eigenen Zeitplan.</p>
      {error && <div className="resource__error mono">{error}</div>}
      <div className="cards">
        {agents?.length === 0 && <div className="table__empty">Noch nichts veröffentlicht.</div>}
        {agents?.map((a) => (
          <article key={a.id} className="card">
            <h2 className="card__title">{a.title}</h2>
            <div className="card__meta mono">
              {a.owner} · V{a.version} · {describeSchedule(a.default_schedule)}
            </div>
            <p className="card__body">{a.goal}</p>
            <div className="card__actions">
              {using.has(a.id) || a.owner === me ? (
                <span className="mono note-cell">IN VERWENDUNG</span>
              ) : (
                <button className="btn btn--primary" onClick={() => void guard(async () => (await api.use(a.id), onUsed()))}>
                  VERWENDEN
                </button>
              )}
              {canManage && (
                <button
                  className="rowbtn rowbtn--danger mono"
                  onClick={() => {
                    const reason = window.prompt('Warum wird der Agent aus dem Katalog genommen? Der Eigentümer liest es.');
                    if (reason?.trim()) void guard(() => api.withdraw(a.id, reason.trim()));
                  }}
                >
                  AUS DEM KATALOG NEHMEN
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
