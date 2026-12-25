import { useCallback, useEffect, useState } from 'react';
import type { BoardTask, Employee, Milestone, ProjectProgress, TaskStatus } from '../../shared/types';
import { TASK_STATUSES } from '../../shared/types';
import { api, ApiError, planning } from '../api';
import { Can } from '../access';
import { fmtDate, fmtHm, parseHours } from '../format';
import { t, tn } from '../i18n';

/**
 * One project as a board. Where a task stands is moved by the person doing it
 * (or a manager); who, by when, how long and which milestone are planned by a
 * manager. Spent, remaining, overdue and a milestone being reached are derived
 * on the server from the hours booked and the date (server/planning.ts).
 */

export const STATUS_LABEL: Record<TaskStatus, string> = { todo: t('To do'), in_progress: t('In progress'), review: t('Review'), done: t('Done{#task}') };

interface Props {
  projectId: number;
  onBack: () => void;
  onAuthLost: () => void;
}

/** "3:00 / 8:00" — spent against the estimate, or spent alone. */
export function fmtEffort(task: Pick<BoardTask, 'spent_minutes' | 'estimate_minutes'>): string {
  return task.estimate_minutes === null ? fmtHm(task.spent_minutes) : `${fmtHm(task.spent_minutes)} / ${fmtHm(task.estimate_minutes)}`;
}

/** The buttons that move a task one column left or right. */
export function MoveButtons({ task, busy, onMove }: { task: BoardTask; busy: boolean; onMove: (status: TaskStatus) => void }) {
  if (!task.can_move) return null;
  const i = TASK_STATUSES.indexOf(task.status);
  const prev = TASK_STATUSES[i - 1];
  const next = TASK_STATUSES[i + 1];
  return (
    <span className="kcard__moves">
      {prev && (
        <button type="button" className="rowbtn mono" disabled={busy} title={t('Back to {column}', { column: STATUS_LABEL[prev] })} onClick={() => onMove(prev)}>
          ←
        </button>
      )}
      {next && (
        <button type="button" className="rowbtn mono" disabled={busy} title={t('On to {column}', { column: STATUS_LABEL[next] })} onClick={() => onMove(next)}>
          {STATUS_LABEL[next].toUpperCase()} →
        </button>
      )}
    </span>
  );
}

export function ProjectBoard({ projectId, onBack, onAuthLost }: Props) {
  const [progress, setProgress] = useState<ProjectProgress | null>(null);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [planning_, setPlanning] = useState<BoardTask | null>(null);
  const [newTask, setNewTask] = useState('');
  const [msName, setMsName] = useState('');
  const [msDate, setMsDate] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const b = await planning.board(projectId);
      setProgress(b.progress);
      setMilestones(b.milestones);
      setTasks(b.tasks);
    } catch (err) {
      handle(err);
    }
  }, [projectId, handle]);

  useEffect(() => {
    void load();
    void api.employees().then(({ employees: list }) => setEmployees(list), handle);
  }, [load, handle]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await load();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  if (!progress) return error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>;
  const milestoneName = (id: number | null) => milestones.find((m) => m.id === id)?.name;
  const overBudget = progress.budget_minutes !== null && progress.spent_minutes > progress.budget_minutes;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← PROJECTS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.04 · BOARD')}</div>
          <h1 className="resource__title">{progress.project_name}</h1>
          <p className="resource__desc">
            {progress.client ?? t('no client')}
            {progress.next_milestone && (
              <>
                {' '}
                {t('· next milestone {name} on {due_date}', { name: progress.next_milestone.name, due_date: fmtDate(progress.next_milestone.due_date) })}
              </>
            )}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="stat-row">
        <div className="stat">
          <div className="stat__label mono">{progress.budget_minutes !== null ? t('SPENT / BUDGET') : t('SPENT')}</div>
          <div className={`stat__value ${overBudget ? 'qty-neg' : ''}`}>
            {fmtHm(progress.spent_minutes)}
            {progress.budget_minutes !== null && ` / ${fmtHm(progress.budget_minutes)}`}
          </div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('ESTIMATED (TASKS)')}</div>
          <div className="stat__value">{fmtHm(progress.estimate_minutes)}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('DONE')}</div>
          <div className="stat__value">
            {progress.counts.done} / {Object.values(progress.counts).reduce((a, b) => a + b, 0)}
          </div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('OVERDUE')}</div>
          <div className={`stat__value ${progress.overdue_tasks > 0 ? 'qty-neg' : ''}`}>{progress.overdue_tasks}</div>
        </div>
      </div>

      <Can level="manage">
        <div className="editbar" style={{ marginTop: 14 }}>
          <input aria-label={t('New task')} className="field__input" placeholder={t('New task')} value={newTask} onChange={(e) => setNewTask(e.target.value)} />
          <button
            className="btn btn--primary"
            disabled={busy || newTask.trim() === ''}
            onClick={() => void run(() => api.createTask(projectId, newTask.trim()).then(() => setNewTask('')))}
          >
            {t('ADD TASK')}
          </button>
        </div>
      </Can>

      <div className="kanban">
        {TASK_STATUSES.map((status) => (
          <div key={status} className="kanban__col">
            <div className="kanban__head mono">
              {STATUS_LABEL[status].toUpperCase()} <span className="table__id">{tasks.filter((task) => task.status === status).length}</span>
            </div>
            {tasks
              .filter((task) => task.status === status)
              .map((task) => (
                <div key={task.id} className={`kcard ${task.overdue ? 'is-overdue' : ''}`}>
                  <div className="kcard__name">{task.name}</div>
                  <div className="kcard__meta mono">
                    {task.assignee_name ?? t('unassigned')}
                    {task.due_date && <span className={task.overdue ? 'qty-neg' : ''}> {t('· due {due_date}', { due_date: fmtDate(task.due_date) })}</span>}
                  </div>
                  <div className="kcard__meta mono">
                    <span className={task.over_estimate ? 'qty-neg' : ''}>{fmtEffort(task)}</span>
                    {task.milestone_id !== null && <> · ◆ {milestoneName(task.milestone_id)}</>}
                  </div>
                  <div className="kcard__actions">
                    <MoveButtons task={task} busy={busy} onMove={(to) => void run(() => planning.move(task.id, to))} />
                    <Can level="manage">
                      <button type="button" className="rowbtn mono" onClick={() => setPlanning(planning_?.id === task.id ? null : task)}>
                        {t('PLAN')}
                      </button>
                    </Can>
                  </div>
                  {planning_?.id === task.id && (
                    <PlanForm
                      task={task}
                      employees={employees}
                      milestones={milestones}
                      busy={busy}
                      onSave={(values) =>
                        void run(async () => {
                          await planning.plan(task.id, values);
                          setPlanning(null);
                        })
                      }
                    />
                  )}
                </div>
              ))}
          </div>
        ))}
      </div>

      <div className="section-title mono">{t('MILESTONES')}</div>
      <Can level="manage">
        <div className="editbar">
          <input aria-label={t('Milestone')} className="field__input" placeholder={t('Milestone, e.g. Go-live')} value={msName} onChange={(e) => setMsName(e.target.value)} />
          <input aria-label={t('Milestone due')} className="field__input field__input--narrow" type="date" value={msDate} onChange={(e) => setMsDate(e.target.value)} />
          <button
            className="btn btn--primary"
            disabled={busy || msName.trim() === '' || msDate === ''}
            onClick={() =>
              void run(async () => {
                await planning.addMilestone(projectId, { name: msName.trim(), due_date: msDate });
                setMsName('');
                setMsDate('');
              })
            }
          >
            {t('ADD MILESTONE')}
          </button>
        </div>
      </Can>
      <div className="table-wrap">
        <table className="table">
          <tbody>
            {milestones.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={4}>
                  {t('NO MILESTONES')}
                </td>
              </tr>
            )}
            {milestones.map((m) => (
              <tr key={m.id}>
                <td className="mono table__id">{fmtDate(m.due_date)}</td>
                <td>◆ {m.name}</td>
                <td className="mono">
                  {m.reached ? (
                    <span className="badge badge--active">{t('REACHED')}</span>
                  ) : m.late ? (
                    <span className="qty-neg">{t('LATE')}</span>
                  ) : (
                    t('OPEN')
                  )}{' '}
                  · {tn(m.task_count, '{done} / {n} task done', '{done} / {n} tasks done', { done: m.done_count })}
                </td>
                <td>
                  <Can level="manage">
                    <div className="table__rowactions">
                      <button
                        className="rowbtn rowbtn--danger"
                        disabled={busy}
                        onClick={() => {
                          if (confirm(t('Delete milestone "{name}"? Its tasks stay.', { name: m.name }))) void run(() => planning.deleteMilestone(m.id));
                        }}
                      >
                        {t('DELETE')}
                      </button>
                    </div>
                  </Can>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PlanForm({
  task,
  employees,
  milestones,
  busy,
  onSave,
}: {
  task: BoardTask;
  employees: Employee[];
  milestones: Milestone[];
  busy: boolean;
  onSave: (values: Record<string, unknown>) => void;
}) {
  const [assignee, setAssignee] = useState(task.assignee_id === null ? '' : String(task.assignee_id));
  const [due, setDue] = useState(task.due_date ?? '');
  const [estimate, setEstimate] = useState(task.estimate_minutes === null ? '' : fmtHm(task.estimate_minutes));
  const [milestone, setMilestone] = useState(task.milestone_id === null ? '' : String(task.milestone_id));
  const [description, setDescription] = useState(task.description ?? '');
  const [problem, setProblem] = useState('');

  return (
    <div className="kcard__plan">
      <select aria-label={t('Assignee')} className="field__input" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
        <option value="">{t('Unassigned')}</option>
        {employees.map((e) => (
          <option key={e.id} value={e.id}>
            {e.name}
          </option>
        ))}
      </select>
      <input aria-label={t('Due')} className="field__input" type="date" value={due} title={t('Due')} onChange={(e) => setDue(e.target.value)} />
      <input aria-label={t('Estimate in hours')} className="field__input" placeholder={t('Estimate, e.g. 8 or 7:30')} value={estimate} onChange={(e) => setEstimate(e.target.value)} />
      <select aria-label={t('Milestone')} className="field__input" value={milestone} onChange={(e) => setMilestone(e.target.value)}>
        <option value="">{t('No milestone')}</option>
        {milestones.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
      <textarea aria-label={t('Description')} className="field__input" rows={2} placeholder={t('Description')} value={description} onChange={(e) => setDescription(e.target.value)} />
      {problem && <div className="qty-neg mono">{problem}</div>}
      <button
        type="button"
        className="btn btn--primary btn--sm"
        disabled={busy}
        onClick={() => {
          const minutes = estimate.trim() === '' ? null : parseHours(estimate);
          if (estimate.trim() !== '' && (minutes === null || minutes <= 0)) {
            setProblem(t('Estimate in hours, e.g. 8 or 7:30'));
            return;
          }
          onSave({
            assignee_id: assignee === '' ? null : Number(assignee),
            due_date: due || null,
            estimate_minutes: minutes,
            milestone_id: milestone === '' ? null : Number(milestone),
            description: description.trim() || null,
          });
        }}
      >
        {t('SAVE PLAN')}
      </button>
    </div>
  );
}
