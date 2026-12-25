import { Fragment, useCallback, useEffect, useState } from 'react';
import type { Agent, ExecutionView, RunFile } from '../../shared/types';
import { Can, useCan } from '../access';
import { api } from '../api';
import { useBusy } from '../busy';
import { cents, describeSchedule, Head, makeGuard, StatusBadge, when } from './common';
import { t } from '../i18n';

type Open = (to: { name: 'interview' } | { name: 'form'; agent: Agent | null } | { name: 'run'; id: number } | { name: 'report'; id: number }) => void;

/**
 * "My agents": what runs for me — my executions, with schedule, next and
 * last run and what they cost this month. Every action here is on my own
 * execution; the agents I own I may also change and publish.
 */
export function MyAgentsView({ open, onAuthLost }: { me: string; open: Open; onAuthLost: () => void }) {
  const [executions, setExecutions] = useState<ExecutionView[] | null>(null);
  const [mine, setMine] = useState<Agent[]>([]);
  const [error, setError] = useState('');
  const [filesOf, setFilesOf] = useState<number | null>(null);

  const reload = useCallback(async () => {
    const [e, a] = await Promise.all([api.executions(), api.agents('mine')]);
    setExecutions(e.executions);
    setMine(a.agents);
  }, []);
  const guard = makeGuard(onAuthLost, setError, reload);
  const { busy, once } = useBusy();

  useEffect(() => {
    void guard(async () => undefined);
    const timer = setInterval(() => void reload().catch(() => undefined), 10_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const owned = new Map(mine.map((a) => [a.id, a]));

  return (
    <section>
      <Head eyebrow={t('MY AGENTS')} title={t('My agents')}>
        <Can level="edit">
          <button className="btn btn--primary" onClick={() => open({ name: 'interview' })}>
            {t('NEW AGENT')}
          </button>
        </Can>
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Agent')}</th>
              <th>{t('Schedule')}</th>
              <th>{t('Next run')}</th>
              <th>{t('Last run')}</th>
              <th className="table__num">{t('Cost (month)')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {executions?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  {t('No agents yet. Create one, or take one from the company agents.')}
                </td>
              </tr>
            )}
            {executions?.map((e) => {
              const agent = owned.get(e.agent_id);
              return (
                <Fragment key={e.id}>
                <tr>
                  <td>
                    {e.agent_title}
                    <div className="note-cell mono">
                      {[
                        `V${e.version}`,
                        agent ? (agent.visibility === 'published' ? t('PUBLISHED') : t('PRIVATE')) : t('FROM THE CATALOGUE'),
                        agent?.withdrawn && t('TAKEN OUT OF THE CATALOGUE'),
                        e.paused && t('PAUSED'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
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
                    <button className="rowbtn mono" disabled={busy} onClick={() => void once(() => guard(async () => open({ name: 'run', id: (await api.runNow(e.id)).run.id })))}>
                      {t('RUN NOW')}
                    </button>
                    <button className="rowbtn mono" title={t('Files the agent may upload in the browser — each time only after your yes')} onClick={() => setFilesOf(filesOf === e.id ? null : e.id)}>
                      {t('FILES')}
                    </button>
                    <button className="rowbtn mono" onClick={() => void guard(() => api.updateExecution(e.id, { paused: !e.paused }))}>
                      {e.paused ? t('RESUME') : t('PAUSE')}
                    </button>
                    {e.newer_version !== null && (
                      <button className="rowbtn mono" title={t('Take over the new version')} onClick={() => void guard(() => api.updateExecution(e.id, { adopt_version: true }))}>
                        {t('TAKE V{version}', { version: e.newer_version })}
                      </button>
                    )}
                    {agent && (
                      <>
                        <button className="rowbtn mono" onClick={() => open({ name: 'form', agent })}>
                          {t('CHANGE')}
                        </button>
                        {!agent.withdrawn && (
                          <button className="rowbtn mono" onClick={() => void guard(() => api.publish(agent.id, agent.visibility !== 'published'))}>
                            {agent.visibility === 'published' ? t('MAKE PRIVATE') : t('PUBLISH')}
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
                {filesOf === e.id && (
                  <tr>
                    <td colSpan={6}>
                      <ExecutionFiles id={e.id} onAuthLost={onAuthLost} />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * "Company agents": what colleagues published. Using one makes my own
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
      <Head eyebrow={t('CATALOGUE{#agents}')} title={t('Company agents')} />
      <p className="resource__desc">{t('Agents your colleagues have published. Whoever uses one gets a copy of their own to run — with their own rights and their own schedule.')}</p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="cards">
        {agents?.length === 0 && <div className="table__empty">{t('Nothing published yet.')}</div>}
        {agents?.map((a) => (
          <article key={a.id} className="card">
            <h2 className="card__title">{a.title}</h2>
            <div className="card__meta mono">
              {a.owner} · V{a.version} · {describeSchedule(a.default_schedule)}
            </div>
            <p className="card__body">{a.goal}</p>
            <div className="card__actions">
              {using.has(a.id) || a.owner === me ? (
                <span className="mono note-cell">{t('IN USE')}</span>
              ) : (
                <button className="btn btn--primary" onClick={() => void guard(async () => (await api.use(a.id), onUsed()))}>
                  {t('USE')}
                </button>
              )}
              {canManage && (
                <button
                  className="rowbtn rowbtn--danger mono"
                  onClick={() => {
                    const reason = window.prompt(t('Why is the agent taken out of the catalogue? Its owner reads this.'));
                    if (reason?.trim()) void guard(() => api.withdraw(a.id, reason.trim()));
                  }}
                >
                  {t('TAKE OUT OF THE CATALOGUE')}
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

/**
 * "Files": files this agent may upload in its browser. Putting one here
 * is not yet sending it — each upload waits for my yes, with the website named.
 */
function ExecutionFiles({ id, onAuthLost }: { id: number; onAuthLost: () => void }) {
  const [files, setFiles] = useState<RunFile[] | null>(null);
  const [error, setError] = useState('');
  const guard = makeGuard(onAuthLost, setError);
  useEffect(() => {
    void guard(async () => setFiles((await api.executionFiles(id)).files));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const add = async (file: File) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    setFiles((await api.addExecutionFile(id, file.name, btoa(binary))).files);
  };
  return (
    <div className="panel">
      <p className="field__hint">
        {t('Files this agent may upload in the browser (PDF, images, CSV, text, XML, Word/Excel/PowerPoint without macros; at most 5, 10 MB each). It sees only the names, and uploads only once you have said yes in the browser.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <ul className="attachments">
        {files?.length === 0 && <li className="field__hint">{t('No files yet.')}</li>}
        {files?.map((f) => (
          <li key={f.id}>
            {f.name} <span className="mono field__hint">{t('{value} KB · doc-{id}', { value: Math.max(1, Math.round(f.size / 1024)), id: f.id })}</span>{' '}
            <button className="rowbtn mono" onClick={() => void guard(async () => setFiles((await api.removeExecutionFile(id, f.id)).files))}>
              {t('REMOVE')}
            </button>
          </li>
        ))}
      </ul>
      <input aria-label={t('Add a file')}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.csv,.txt,.xml,.docx,.xlsx,.pptx"
        onChange={(ev) => {
          const file = ev.target.files?.[0];
          ev.target.value = '';
          if (file) void guard(() => add(file));
        }}
      />
    </div>
  );
}
