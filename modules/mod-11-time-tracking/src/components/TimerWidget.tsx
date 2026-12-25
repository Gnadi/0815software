import { useCallback, useEffect, useRef, useState } from 'react';
import type { Project, RunningTimer } from '../../shared/types';
import { api, ApiError, timer as timerApi } from '../api';
import { Can } from '../access';
import { fmtHm } from '../format';
import { fmtTime } from '../when';
import { t } from '../i18n';

/**
 * Start, change, stop or discard the person's timer (server/timer.ts). The
 * clock runs on the server; this only shows it, ticking from `started_at`.
 * Stopping writes an ordinary entry — capped at local midnight and the daily
 * maximum — and `onStopped` lets the screen around it reload.
 */
export function TimerWidget({ employeeId, onStopped, onError }: { employeeId: number; onStopped?: () => void; onError: (err: unknown) => void }) {
  const [running, setRunning] = useState<RunningTimer | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [note, setNote] = useState('');
  const [stoppedAt, setStoppedAt] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  // Held in a ref: screens pass a fresh callback each render, which must not reload the timer every time.
  const report = useRef(onError);
  report.current = onError;

  const load = useCallback(async () => {
    try {
      const [found, p] = await Promise.all([timerApi.get(employeeId), api.projects(true)]);
      setRunning(found.timer);
      setProjects(p.projects);
      if (found.timer) {
        setProjectId(String(found.timer.project_id));
        setTaskId(found.timer.task_id === null ? '' : String(found.timer.task_id));
        setNote(found.timer.note ?? '');
      }
    } catch (err) {
      report.current(err);
    }
  }, [employeeId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Re-render twice a minute so the elapsed time moves; the figure itself is derived from started_at.
  useEffect(() => {
    if (!running) return;
    const tick = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(tick);
  }, [running]);

  async function run(action: () => Promise<string | void>) {
    setBusy(true);
    setMessage('');
    try {
      const outcome = await action();
      if (outcome) setMessage(outcome);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.details.length > 0) setMessage(`${err.message}: ${err.details.map((d) => d.message).join(' · ')}`);
      else if (err instanceof ApiError && err.status !== 401) setMessage(err.message);
      else report.current(err);
    } finally {
      setBusy(false);
    }
  }

  const project = projects.find((p) => String(p.id) === projectId);
  const body = () => ({ employee_id: employeeId, project_id: Number(projectId), task_id: taskId === '' ? null : Number(taskId), note: note.trim() || null });
  const elapsed = running ? Math.max(0, Math.floor((Date.now() - Date.parse(running.started_at)) / 60_000)) : 0;

  return (
    <div className={`timer ${running ? 'is-running' : ''}`}>
      <div className="timer__head mono">
        <span>{running ? t('⏱ RUNNING {elapsed}', { elapsed: fmtHm(elapsed) }) : t('⏱ TIMER')}</span>
        {running && <span className="table__id">{t('since {time}', { time: fmtTime(running.started_at) })}</span>}
      </div>
      <div className="editbar">
        <select aria-label={t('Project')} className="field__input" value={projectId} onChange={(e) => (setProjectId(e.target.value), setTaskId(''))}>
          <option value="">{t('Project…')}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.client ? ` · ${p.client}` : ''}
            </option>
          ))}
        </select>
        <select aria-label={t('Task')} className="field__input" value={taskId} onChange={(e) => setTaskId(e.target.value)} disabled={!project || project.tasks.length === 0}>
          <option value="">{t('No task')}</option>
          {project?.tasks
            .filter((task) => task.active)
            .map((task) => (
              <option key={task.id} value={task.id}>
                {task.name}
              </option>
            ))}
        </select>
        <input aria-label={t('Note')} className="field__input" placeholder={t('Note')} value={note} onChange={(e) => setNote(e.target.value)} />
        <Can>
          {!running ? (
            <button className="btn btn--primary" disabled={busy || projectId === ''} onClick={() => void run(async () => void (await timerApi.start(body())))}>
              {t('START')}
            </button>
          ) : (
            <>
              <button className="btn" disabled={busy || projectId === ''} title={t('Book the running time to this project instead')} onClick={() => void run(async () => void (await timerApi.update(body())))}>
                {t('CHANGE')}
              </button>
              <input aria-label={t('When you finished today')}
                className="field__input field__input--narrow"
                type="time"
                title={t('Forgot to stop? When did you finish (today)')}
                value={stoppedAt}
                onChange={(e) => setStoppedAt(e.target.value)}
              />
              <button
                className="btn btn--primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    // Today at that time, in the browser's own clock; the server refuses a time before the start or in the future.
                    let at: string | undefined;
                    if (stoppedAt) {
                      const [h, m] = stoppedAt.split(':').map(Number);
                      const d = new Date();
                      d.setHours(h!, m!, 0, 0);
                      at = d.toISOString();
                    }
                    const r = await timerApi.stop({ employee_id: employeeId, stopped_at: at });
                    setStoppedAt('');
                    onStopped?.();
                    if (r.discarded) return t('Under a minute — nothing was booked.');
                    return r.capped ? t('Booked {minutes} — capped at midnight or the daily maximum; correct it if you worked on.', { minutes: fmtHm(r.minutes) }) : t('Booked {minutes}.', { minutes: fmtHm(r.minutes) });
                  })
                }
              >
                {t('STOP')}
              </button>
              <button
                className="rowbtn rowbtn--danger"
                disabled={busy}
                onClick={() => {
                  if (confirm(t('Throw this timer away? Nothing is booked.'))) void run(async () => void (await timerApi.discard({ employee_id: employeeId })));
                }}
              >
                {t('DISCARD')}
              </button>
            </>
          )}
        </Can>
      </div>
      {message && <div className="mono table__id">{message}</div>}
    </div>
  );
}
