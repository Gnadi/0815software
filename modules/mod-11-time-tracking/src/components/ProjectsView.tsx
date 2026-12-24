import { useCallback, useEffect, useState } from 'react';
import type { Project, ProjectProgress } from '../../shared/types';
import { api, ApiError, planning } from '../api';
import { useBusy } from '../busy';
import { fmtEur, fmtHm, parseHours } from '../format';
import { centsToInput, parseEurToCents } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { Can } from '../access';
import { ProjectBoard } from './ProjectBoard';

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
      else setError(err instanceof Error ? err.message : 'Failed to load');
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setError('');
    const budget = draft.budget_hours.trim() === '' ? null : parseHours(draft.budget_hours);
    if (draft.budget_hours.trim() !== '' && (budget === null || budget <= 0)) {
      setError('Budget in hours, e.g. 80 or 37:30 — or empty for none');
      return;
    }
    const rate = draft.rate_eur.trim() === '' ? 0 : parseEurToCents(draft.rate_eur);
    if (rate === null) {
      setError('The hourly rate is an amount, e.g. 95 or 95,50');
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
      setError(err instanceof Error ? err.message : 'Failed to save');
    }
  }

  async function remove(p: Project) {
    if (!confirm(`Delete "${p.name}"? (Only possible with no entries — otherwise archive it.)`)) return;
    setError('');
    try {
      await api.deleteProject(p.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete');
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
      setError(err instanceof Error ? err.message : 'Failed');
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
      setError(err instanceof Error ? err.message : 'Failed to add task');
    }
  }

  async function removeTask(id: number, name: string) {
    if (!confirm(`Delete the task "${name}"?`)) return;
    setError('');
    try {
      await api.deleteTask(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete task');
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
          <div className="resource__eyebrow mono">§ TT.04 · ALLOCATION</div>
          <h1 className="resource__title">Projects &amp; Tasks</h1>
          <p className="resource__desc">
            What time is booked against, and the work to plan. Each project carries a billable
            default, an hourly rate and an optional budget in hours; open a project's board to
            plan its tasks and milestones. A project with entries can't be deleted — archive it.
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <Can level="manage">
        <div className="editbar editbar--wrap">
          <input aria-label="Project name"
            className="field__input"
            placeholder="Project name"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <input aria-label="Client (optional)"
            className="field__input"
            placeholder="Client (optional)"
            value={draft.client}
            onChange={(e) => setDraft({ ...draft, client: e.target.value })}
          />
          <label className="inline-check mono">
            <input
              type="checkbox"
              checked={draft.billable_default}
              onChange={(e) => setDraft({ ...draft, billable_default: e.target.checked })}
            />
            BILLABLE
          </label>
          <DecimalInput aria-label="Rate in euro per hour" money className="field__input field__input--narrow" placeholder="Rate €/h" value={draft.rate_eur} onText={(rate_eur) => setDraft({ ...draft, rate_eur })} />
          {editing && (
            <label className="inline-check mono" title="Hours before this day keep the rate they had. Empty: from today.">
              RATE FROM
              <input className="field__input" type="date" value={draft.rate_from} onChange={(e) => setDraft({ ...draft, rate_from: e.target.value })} />
            </label>
          )}
          <input aria-label="Budget in hours (optional)"
            className="field__input field__input--narrow"
            placeholder="Budget h (optional)"
            value={draft.budget_hours}
            onChange={(e) => setDraft({ ...draft, budget_hours: e.target.value })}
          />
          <button className="btn btn--primary" onClick={() => void once(save)} disabled={!draft.name.trim() || busy}>
            {editing ? 'SAVE' : 'ADD'}
          </button>
          {editing && (
            <button
              className="btn btn--ghost"
              onClick={() => {
                setEditing(null);
                setDraft(EMPTY);
              }}
            >
              CANCEL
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
                  {p.name} {!p.active && <span className="badge badge--offboarded">ARCHIVED</span>}
                </div>
                <div className="pcard__meta mono">
                  {p.client ?? 'no client'} · {p.billable_default ? 'BILLABLE' : 'NON-BILLABLE'} ·{' '}
                  {fmtEur(p.rate_cents)}/h · {p.entry_count} entries
                </div>
                {p.rates.length > 1 && (
                  <div className="pcard__meta mono">
                    RATES: {p.rates.map((r) => `${fmtEur(r.rate_cents)}${r.valid_from ? ` from ${r.valid_from} (${r.actor})` : ' at first'}`).join(' · ')}
                  </div>
                )}
                <ProgressLine progress={progress.get(p.id)} />
              </div>
              <div className="table__rowactions">
                <button className="rowbtn" onClick={() => setBoardFor(p.id)}>
                  BOARD →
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
                    EDIT
                  </button>
                </Can>
                <Can level="manage">
                  <button className="rowbtn" onClick={() => void toggleArchive(p)}>
                    {p.active ? 'ARCHIVE' : 'RESTORE'}
                  </button>
                </Can>
                <Can level="manage">
                  <button
                    className="rowbtn rowbtn--danger"
                    onClick={() => void remove(p)}
                    disabled={p.entry_count > 0}
                    title={p.entry_count > 0 ? 'Has entries — archive instead' : ''}
                  >
                    DELETE
                  </button>
                </Can>
              </div>
            </div>
            <div className="pcard__tasks">
              {p.tasks.map((t) => (
                <span key={t.id} className="taskchip mono">
                  {t.name}
                  <Can level="manage">
                    <button
                      className="taskchip__x"
                      onClick={() => void removeTask(t.id, t.name)}
                      disabled={t.entry_count > 0}
                      title={t.entry_count > 0 ? 'Has entries' : 'Remove task'}
                    >
                      ×
                    </button>
                  </Can>
                </span>
              ))}
              <Can level="manage">
                <span className="taskchip taskchip--add">
                  <input aria-label={`New task for ${p.name}`}
                    className="taskchip__input mono"
                    placeholder="+ task"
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
        {projects && projects.length === 0 && <div className="table__empty mono">NO PROJECTS YET</div>}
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
        {fmtHm(progress.spent_minutes)} h spent{progress.budget_minutes !== null && ` of ${fmtHm(progress.budget_minutes)} h budget`}
      </span>
      {total > 0 && ` · ${progress.counts.done}/${total} tasks done`}
      {progress.overdue_tasks > 0 && <span className="qty-neg"> · {progress.overdue_tasks} overdue</span>}
      {progress.next_milestone && ` · ◆ ${progress.next_milestone.name} ${progress.next_milestone.due_date}`}
    </div>
  );
}
