import { useCallback, useEffect, useState } from 'react';
import type { Project, ProjectProgress } from '../../shared/types';
import { api, ApiError, planning } from '../api';
import { useBusy } from '../busy';
import { fmtDate, fmtEur, fmtHm, parseHours } from '../format';
import { centsToInput, parseEurToCents } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { Can } from '../access';
import { ProjectBoard } from './ProjectBoard';
import { t, tn } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

interface Draft {
  name: string;
  client: string;
  billable_default: boolean;
  rate_eur: string;
  /** The day a changed rate starts to hold; empty: today. */
  rate_from: string;
  budget_hours: string;
  active: boolean;
}

const EMPTY: Draft = { name: '', client: '', billable_default: true, rate_eur: '0', rate_from: '', budget_hours: '', active: true };

export function ProjectsView({ onAuthLost }: Props) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editing, setEditing] = useState<number | null>(null);
  const [taskName, setTaskName] = useState<Record<number, string>>({});
  const [progress, setProgress] = useState<Map<number, ProjectProgress>>(new Map());
  const [boardFor, setBoardFor] = useState<number | null>(null);

  const { busy, once } = useBusy();

  const load = useCallback(async () => {
    try {
      const [{ projects: list }, { projects: figures }] = await Promise.all([api.projects(), planning.portfolio(true)]);
      setProjects(list);
      setProgress(new Map(figures.map((f) => [f.project_id, f])));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setError('');
    const budget = draft.budget_hours.trim() === '' ? null : parseHours(draft.budget_hours);
    if (draft.budget_hours.trim() !== '' && (budget === null || budget <= 0)) {
      setError(t('Budget in hours, e.g. 80 or 37:30 — or empty for none'));
      return;
    }
    const rate = draft.rate_eur.trim() === '' ? 0 : parseEurToCents(draft.rate_eur);
    if (rate === null) {
      setError(t('The hourly rate is an amount, e.g. 95 or 95,50'));
      return;
    }
    try {
      const values = {
        budget_minutes: budget,
        name: draft.name,
        client: draft.client || null,
        billable_default: draft.billable_default,
        rate_cents: rate,
        rate_valid_from: editing && draft.rate_from ? draft.rate_from : undefined,
        active: draft.active,
      };
      if (editing) await api.updateProject(editing, values);
      else await api.createProject(values);
      setDraft(EMPTY);
      setEditing(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to save'));
    }
  }

  async function remove(p: Project) {
    if (!confirm(t('Delete "{name}"? (Only possible with no entries — otherwise archive it.)', { name: p.name }))) return;
    setError('');
    try {
      await api.deleteProject(p.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to delete'));
    }
  }

  async function toggleArchive(p: Project) {
    setError('');
    try {
      await api.updateProject(p.id, {
        name: p.name,
        client: p.client,
        billable_default: p.billable_default,
        active: !p.active,
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed'));
    }
  }

  async function addTask(projectId: number) {
    const name = (taskName[projectId] ?? '').trim();
    if (!name) return;
    setError('');
    try {
      await api.createTask(projectId, name);
      setTaskName((m) => ({ ...m, [projectId]: '' }));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to add task'));
    }
  }

  async function removeTask(id: number, name: string) {
    if (!confirm(t('Delete the task "{name}"?', { name }))) return;
    setError('');
    try {
      await api.deleteTask(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to delete task'));
    }
  }

  if (boardFor !== null) {
    return (
      <ProjectBoard
        projectId={boardFor}
        onBack={() => {
          setBoardFor(null);
          void load();
        }}
        onAuthLost={onAuthLost}
      />
    );
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ TT.04 · ALLOCATION')}</div>
          <h1 className="resource__title">{t('Projects & Tasks')}</h1>
          <p className="resource__desc">
            {t('What time is booked against, and the work to plan. Each project carries a billable default, an hourly rate and an optional budget in hours; open a project\'s board to plan its tasks and milestones. A project with entries can\'t be deleted — archive it.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <Can level="manage">
        <div className="editbar editbar--wrap">
          <input aria-label={t('Project name')}
            className="field__input"
            placeholder={t('Project name')}
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <input aria-label={t('Client (optional)')}
            className="field__input"
            placeholder={t('Client (optional)')}
            value={draft.client}
            onChange={(e) => setDraft({ ...draft, client: e.target.value })}
          />
          <label className="inline-check mono">
            <input
              type="checkbox"
              checked={draft.billable_default}
              onChange={(e) => setDraft({ ...draft, billable_default: e.target.checked })}
            />
            {t('BILLABLE')}
          </label>
          <DecimalInput aria-label={t('Rate in euro per hour')} money className="field__input field__input--narrow" placeholder={t('Rate €/h')} value={draft.rate_eur} onText={(rate_eur) => setDraft({ ...draft, rate_eur })} />
          {editing && (
            <label className="inline-check mono" title={t('Hours before this day keep the rate they had. Empty: from today.')}>
              {t('RATE FROM')}
              <input className="field__input" type="date" value={draft.rate_from} onChange={(e) => setDraft({ ...draft, rate_from: e.target.value })} />
            </label>
          )}
          <input aria-label={t('Budget in hours (optional)')}
            className="field__input field__input--narrow"
            placeholder={t('Budget h (optional)')}
            value={draft.budget_hours}
            onChange={(e) => setDraft({ ...draft, budget_hours: e.target.value })}
          />
          <button className="btn btn--primary" onClick={() => void once(save)} disabled={!draft.name.trim() || busy}>
            {editing ? t('SAVE') : t('ADD')}
          </button>
          {editing && (
            <button
              className="btn btn--ghost"
              onClick={() => {
                setEditing(null);
                setDraft(EMPTY);
              }}
            >
              {t('CANCEL')}
            </button>
          )}
        </div>
      </Can>

      <div className="cards">
        {projects?.map((p) => (
          <div key={p.id} className={`pcard ${p.active ? '' : 'is-archived'}`}>
            <div className="pcard__head">
              <div>
                <div className="pcard__name">
                  {p.name} {!p.active && <span className="badge badge--offboarded">{t('ARCHIVED')}</span>}
                </div>
                <div className="pcard__meta mono">
                  {p.client ?? t('no client')} · {p.billable_default ? t('BILLABLE') : t('NON-BILLABLE')} ·{' '}
                  {fmtEur(p.rate_cents)}/h · {tn(p.entry_count, '{n} entry', '{n} entries')}
                </div>
                {p.rates.length > 1 && (
                  <div className="pcard__meta mono">
                    {t('RATES: {rates}', { rates: p.rates.map((r) => (r.valid_from ? t('{rate} from {date} ({person})', { rate: fmtEur(r.rate_cents), date: fmtDate(r.valid_from), person: r.actor }) : t('{rate} at first', { rate: fmtEur(r.rate_cents) }))).join(' · ') })}
                  </div>
                )}
                <ProgressLine progress={progress.get(p.id)} />
              </div>
              <div className="table__rowactions">
                <button className="rowbtn" onClick={() => setBoardFor(p.id)}>
                  {t('BOARD →')}
                </button>
                <Can level="manage">
                  <button
                    className="rowbtn"
                    onClick={() => {
                      setEditing(p.id);
                      setDraft({
                        name: p.name,
                        client: p.client ?? '',
                        billable_default: p.billable_default,
                        rate_eur: centsToInput(p.rate_cents),
                        rate_from: '',
                        budget_hours: p.budget_minutes === null ? '' : fmtHm(p.budget_minutes),
                        active: p.active,
                      });
                    }}
                  >
                    {t('EDIT')}
                  </button>
                </Can>
                <Can level="manage">
                  <button className="rowbtn" onClick={() => void toggleArchive(p)}>
                    {p.active ? t('ARCHIVE') : t('RESTORE')}
                  </button>
                </Can>
                <Can level="manage">
                  <button
                    className="rowbtn rowbtn--danger"
                    onClick={() => void remove(p)}
                    disabled={p.entry_count > 0}
                    title={p.entry_count > 0 ? t('Has entries — archive instead') : ''}
                  >
                    {t('DELETE')}
                  </button>
                </Can>
              </div>
            </div>
            <div className="pcard__tasks">
              {p.tasks.map((task) => (
                <span key={task.id} className="taskchip mono">
                  {task.name}
                  <Can level="manage">
                    <button
                      className="taskchip__x"
                      onClick={() => void removeTask(task.id, task.name)}
                      disabled={task.entry_count > 0}
                      title={task.entry_count > 0 ? t('Has entries') : t('Remove task')}
                    >
                      ×
                    </button>
                  </Can>
                </span>
              ))}
              <Can level="manage">
                <span className="taskchip taskchip--add">
                  <input aria-label={t('New task for {name}', { name: p.name })}
                    className="taskchip__input mono"
                    placeholder={t('+ task')}
                    value={taskName[p.id] ?? ''}
                    onChange={(e) => setTaskName((m) => ({ ...m, [p.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void once(() => addTask(p.id));
                    }}
                  />
                </span>
              </Can>
            </div>
          </div>
        ))}
        {projects && projects.length === 0 && <div className="table__empty mono">{t('NO PROJECTS YET')}</div>}
      </div>
    </div>
  );
}

/** Where a project stands, in one line — all of it derived on the server. */
function ProgressLine({ progress }: { progress: ProjectProgress | undefined }) {
  if (!progress) return null;
  const total = Object.values(progress.counts).reduce((a, b) => a + b, 0);
  const over = progress.budget_minutes !== null && progress.spent_minutes > progress.budget_minutes;
  return (
    <div className="pcard__meta mono">
      <span className={over ? 'qty-neg' : ''}>
        {progress.budget_minutes === null
          ? t('{spent} h spent', { spent: fmtHm(progress.spent_minutes) })
          : t('{spent} h spent of {budget} h budget', { spent: fmtHm(progress.spent_minutes), budget: fmtHm(progress.budget_minutes) })}
      </span>
      {total > 0 && ` · ${tn(total, '{done}/{n} task done', '{done}/{n} tasks done', { done: progress.counts.done })}`}
      {progress.overdue_tasks > 0 && <span className="qty-neg"> {t('· {overdue_tasks} overdue', { overdue_tasks: progress.overdue_tasks })}</span>}
      {progress.next_milestone && ` · ◆ ${progress.next_milestone.name} ${fmtDate(progress.next_milestone.due_date)}`}
    </div>
  );
}
