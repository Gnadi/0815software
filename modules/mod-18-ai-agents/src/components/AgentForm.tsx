import { useEffect, useState, type FormEvent } from 'react';
import type { Agent, AgentDefinition, ModelChoice, Schedule, Tier, TierChoice } from '../../shared/types';
import { api, ApiError } from '../api';
import { centsToInput, parseEurToCents } from '../numbers';
import { Head } from './common';
import { momentInput } from '../moment-input';
import { said, t, verbatim } from '../i18n';

/**
 * Create or change an agent. Saving is the confirmation: what the server
 * stores is exactly what this form sends, checked there (invariant 9). A
 * change makes a new version; people who use a published agent keep theirs
 * until they take the new one.
 */
/** What the interview proposed: it only fills the form, the person saves it. */
export type Draft = Pick<AgentDefinition, 'title' | 'goal' | 'instructions' | 'tools' | 'run_budget_cents' | 'default_schedule'>;

/**
 * More actions than this and a model on the company's own server picks the
 * wrong one or none (docs/LOCAL-AI.md): every action's description is part of
 * each question, and a small model loses track of a long list.
 */
const LOCAL_TOOLS_HINT = 8;

const TIER_LABEL: Record<Tier, string> = { small: t('Class small'), medium: t('Class medium'), large: t('Class large') };

export function AgentForm({
  agent,
  draft,
  onDone,
  onAuthLost,
}: {
  agent: Agent | null;
  draft?: Draft | null;
  /** Saved or not; with the trial run's id when the person asked for one. */
  onDone: (result: { saved: boolean; trialRunId?: number }) => void;
  onAuthLost: () => void;
}) {
  const start = agent ?? draft ?? null;
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [tiers, setTiers] = useState<TierChoice[]>([]);
  const [demo, setDemo] = useState(false);
  const [title, setTitle] = useState(start?.title ?? '');
  const [goal, setGoal] = useState(start?.goal ?? '');
  const [instructions, setInstructions] = useState(start?.instructions ?? '');
  // "tier:small" or "model:3" — one select for both, a class first.
  const [choice, setChoice] = useState<string | null>(agent ? (agent.tier ? `tier:${agent.tier}` : `model:${agent.model_id}`) : null);
  const [budget, setBudget] = useState(start?.run_budget_cents == null ? '' : centsToInput(start.run_budget_cents));
  const initial = start?.default_schedule ?? { kind: 'manual' };
  const [kind, setKind] = useState<Schedule['kind']>(initial.kind);
  const [cron, setCron] = useState(initial.kind === 'cron' ? initial.cron : 'CRON_TZ=Europe/Vienna 45 7 * * 1-5');
  const [once, setOnce] = useState(initial.kind === 'once' ? momentInput(initial.at) : '');
  // "module/action", e.g. "support-tickets/ticket.created".
  const [onEvent, setOnEvent] = useState(initial.kind === 'event' ? `${initial.module}/${initial.action}` : '');
  const [events, setEvents] = useState<Awaited<ReturnType<typeof api.events>> | null>(null);
  const [tools, setTools] = useState<string[]>(start?.tools ?? []);
  // "Check an implementation" (server/checks.ts): a preview and steps make it a check agent.
  const [checking, setChecking] = useState(agent?.check != null);
  const [preview, setPreview] = useState(agent?.check?.preview_url ?? '');
  const [steps, setSteps] = useState((agent?.check?.steps ?? []).join('\n'));
  const [actions, setActions] = useState<Awaited<ReturnType<typeof api.actions>> | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .models()
      .then((r) => {
        setModels(r.models);
        setTiers(r.tiers);
        setDemo(r.demo);
        // A new agent gets the small class: the admin's own order, local
        // models first, and it survives the model behind it being swapped.
        const preset = r.tiers.find((c) => c.tier === 'small') ?? r.tiers[0];
        setChoice((was) => was ?? (preset ? `tier:${preset.tier}` : r.models[0] ? `model:${r.models[0].id}` : null));
      })
      .catch((err) => (err instanceof ApiError && err.status === 401 ? onAuthLost() : setError(err instanceof ApiError ? said(err.message) : t('The models could not be loaded'))));
    api
      .events()
      .then(setEvents)
      .catch(() => setEvents({ available: false, sources: [] }));
    api
      .actions()
      .then(setActions)
      .catch(() => setActions({ available: false, actions: [], problems: [t('The actions could not be loaded')] }));
  }, [onAuthLost]);

  const modules = [...new Set((actions?.actions ?? []).map((a) => a.module_label))];

  async function save(event: FormEvent) {
    event.preventDefault();
    // Which button sent it: state set in its onClick would not be read yet here.
    const trial = ((event.nativeEvent as SubmitEvent).submitter as HTMLElement | null)?.dataset.trial === 'yes';
    setErrors({});
    setError('');
    const [eventModule = '', eventAction = ''] = onEvent.split('/');
    const schedule: Schedule =
      kind === 'manual'
        ? { kind }
        : kind === 'once'
          ? { kind, at: once ? new Date(once).toISOString() : '' }
          : kind === 'event'
            ? { kind, module: eventModule, action: eventAction }
            : { kind, cron };
    const def: AgentDefinition = {
      title,
      goal,
      instructions,
      ...(choice?.startsWith('tier:') ? { model_id: null, tier: choice.slice(5) as Tier } : { model_id: choice ? Number(choice.slice(6)) : -1 }),
      tools,
      run_budget_cents: budget.trim() === '' ? null : (parseEurToCents(budget) ?? -1),
      default_schedule: schedule,
      ...(checking ? { check: { preview_url: preview.trim(), steps: steps.split('\n').map((s) => s.trim()).filter(Boolean) } } : {}),
    };
    try {
      if (agent) {
        await api.updateAgent(agent.id, def);
        return onDone({ saved: true });
      }
      const { execution } = await api.createAgent(def);
      // A trial run: once, now, not on the schedule, and nobody is notified — the person is watching.
      if (trial) return onDone({ saved: true, trialRunId: (await api.runNow(execution.id, true)).run.id });
      onDone({ saved: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      if (err instanceof ApiError && err.details.length) setErrors(Object.fromEntries(err.details.map((d) => [d.field.split('.')[0]!, said(d.message)])));
      setError(err instanceof ApiError ? said(err.message) : t('Could not be saved'));
    }
  }

  const local =
    (choice?.startsWith('tier:') ? tiers.find((c) => `tier:${c.tier}` === choice)?.local : models.find((m) => `model:${m.id}` === choice)?.local) === true;

  const field = (name: string, label: string, input: React.ReactNode, hint?: string) => (
    <label className="field">
      <span className="field__label mono">{label}</span>
      {input}
      {hint && <span className="field__hint">{hint}</span>}
      {errors[name] && <span className="field__error mono" role="alert">{errors[name]}</span>}
    </label>
  );

  return (
    <section>
      <button className="backlink mono" onClick={() => onDone({ saved: false })}>
        {t('← BACK')}
      </button>
      <Head eyebrow={agent ? t('AGENT {id} · VERSION {version}', { id: agent.id, version: agent.version }) : t('NEW AGENT')} title={agent ? agent.title : t('New agent')} />
      {draft && !agent && <div className="notice">{t('Draft from the conversation. Only what you check and confirm here is saved.')}</div>}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {demo && <div className="notice">{t('No AI platform is connected: agents run with the demo model, which writes a sample answer without AI.')}</div>}
      <form className="form" onSubmit={(e) => void save(e)}>
        {field('title', t('Title'), <input className="field__input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />)}
        {field(
          'goal',
          t('Goal'),
          <textarea className="field__input" rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />,
          t('One sentence: what should be different afterwards. No agent takes decisions about people (hiring, dismissal, rating).'),
        )}
        {field(
          'check',
          t('Check an implementation'),
          <label className="mono">
            <input type="checkbox" checked={checking} onChange={(e) => setChecking(e.target.checked)} /> {t('Check agent: goes through steps on a preview and writes a check protocol with screenshots')}
          </label>,
          t('Needs the browser actions (with the screenshot). The preview address must be part of the browser’s approval.'),
        )}
        {checking && field('check.preview_url', t('Preview address'), <input className="field__input" value={preview} placeholder={verbatim('http://preview.company.internal:3000/')} onChange={(e) => setPreview(e.target.value)} />)}
        {checking &&
          field(
            'check.steps',
            t('Check steps'),
            <textarea className="field__input" rows={6} value={steps} placeholder={t('Sign in as the test customer\nCreate an offer\nOpen the PDF — the total must be €1,234.00')} onChange={(e) => setSteps(e.target.value)} />,
            t('One step per line, in everyday words. Each gets passed / failed / not checkable, with a screenshot.'),
          )}
        {field('instructions', t('Instructions'), <textarea className="field__input" rows={5} value={instructions} onChange={(e) => setInstructions(e.target.value)} />, t('How the agent should go about it — optional.'))}
        {field(
          'model_id',
          t('Model'),
          <select className="field__input" value={choice ?? ''} onChange={(e) => setChoice(e.target.value)}>
            {tiers.length > 0 && (
              <optgroup label={t('Class — the administration decides the models')}>
                {tiers.map((c) => {
                  const tier = TIER_LABEL[c.tier];
                  const names = c.models.map(said).join(', ');
                  return (
                    <option key={c.tier} value={`tier:${c.tier}`}>
                      {c.local ? t('{tier} ({models}) — on your own server', { tier, models: names }) : `${tier} (${names})`}
                    </option>
                  );
                })}
              </optgroup>
            )}
            <optgroup label={t('One particular model')}>
              {models.map((m) => (
                <option key={m.id} value={`model:${m.id}`}>
                  {m.personal_data ? said(m.label) : t('{model} — no personal data', { model: said(m.label) })}
                </option>
              ))}
            </optgroup>
          </select>,
          local
            ? t('Runs on your own server: costs nothing per run, but takes seconds to minutes per step. Best with few actions, and scheduled at night.')
            : t('Only models the administration has approved. A class stays valid when the administration swaps the model behind it.'),
        )}
        {local && tools.length > LOCAL_TOOLS_HINT && (
          <div className="notice">
            {t('{n} actions for a model on your own server: from about {limit} it picks the wrong one more often. Leave on only the actions this agent really needs.', { n: tools.length, limit: LOCAL_TOOLS_HINT })}
          </div>
        )}
        {field(
          'tools',
          t('Actions'),
          <div className="actions">
            {actions && !actions.available && <span className="field__hint">{t('No modules are connected — that needs PS-01 and the modules’ addresses.')}</span>}
            {actions?.available && actions.actions.length === 0 && actions.problems.length === 0 && (
              <span className="field__hint">{t('No actions yet: the administration switches modules on for agents one by one (Connectors → Modules for agents).')}</span>
            )}
            {actions?.problems.map((p) => (
              <span key={p} className="field__hint">
                {said(p)}
              </span>
            ))}
            {modules.map((label) => (
              <fieldset key={label} className="actions__module">
                <legend className="mono">{said(label)}</legend>
                {actions!.actions
                  .filter((a) => a.module_label === label)
                  .map((a) => (
                    <label key={a.name} className="actions__item" title={a.description}>
                      <input
                        type="checkbox"
                        checked={tools.includes(a.name)}
                        onChange={(e) => setTools((was) => (e.target.checked ? [...was, a.name] : was.filter((x) => x !== a.name)))}
                      />
                      <span>{a.title}</span>
                      {/* Never done by the agent itself: it becomes a proposal its person approves. */}
                      {a.access === 'write' && <span className="badge badge--run-queued mono" title={t('The agent only proposes it; it is carried out once you have approved it.')}>{t('proposes')}</span>}
                    </label>
                  ))}
              </fieldset>
            ))}
            {tools
              .filter((name) => actions && !actions.actions.some((a) => a.name === name))
              .map((name) => (
                <span key={name} className="field__hint">
                  {t('{action} is not available to you at the moment.', { action: name })}
                </span>
              ))}
          </div>,
          t('The agent reads only what you may see in the module yourself, no more. What would change something, it only proposes.'),
        )}
        {field('run_budget_cents', t('Highest cost per run (€)'), <input className="field__input" inputMode="decimal" value={budget} placeholder={t('no limit of its own')} onChange={(e) => setBudget(e.target.value)} />)}
        {field(
          'default_schedule',
          t('Schedule'),
          <div className="schedule">
            <select aria-label={t('Schedule')} className="field__input" value={kind} onChange={(e) => setKind(e.target.value as Schedule['kind'])}>
              <option value="manual">{t('Only by hand')}</option>
              <option value="once">{t('Once')}</option>
              <option value="cron">{t('Recurring (cron)')}</option>
              {(events?.available || kind === 'event') && <option value="event">{t('On an event')}</option>}
            </select>
            {kind === 'once' && <input aria-label={t('Date and time')} className="field__input" type="datetime-local" value={once} onChange={(e) => setOnce(e.target.value)} />}
            {kind === 'cron' && <input aria-label={t('Cron expression')} className="field__input mono" value={cron} onChange={(e) => setCron(e.target.value)} />}
            {kind === 'event' && (
              <select aria-label={t('Event')} className="field__input" value={onEvent} onChange={(e) => setOnEvent(e.target.value)}>
                <option value="">{t('— Choose an event —')}</option>
                {events?.sources.map((s) => (
                  <optgroup key={s.slug} label={said(s.label)}>
                    {s.events.map((ev) => (
                      <option key={ev.action} value={`${s.slug}/${ev.action}`}>
                        {said(ev.label)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            )}
          </div>,
          kind === 'cron'
            ? local
              ? t('Minute hour day month weekday, with the time zone in front. On your own server best at night (such as CRON_TZ=Europe/Vienna 0 2 * * 1-5): then nobody waits behind the agent.')
              : t('Minute hour day month weekday, with the time zone in front. At most every 15 minutes.')
            : kind === 'event'
              ? t('The agent starts when this happens in the module, and reads the record with its actions — choose an action of that module for it. At most 20 runs a day.')
              : undefined,
        )}
        <div className="form__actions">
          <button className="btn btn--primary" type="submit" disabled={title.trim() === '' || goal.trim() === '' || choice === null}>
            {agent ? t('SAVE NEW VERSION') : t('CREATE AGENT')}
          </button>
          {!agent && (
            <button className="btn" type="submit" data-trial="yes" disabled={title.trim() === '' || goal.trim() === '' || choice === null}>
              {t('CREATE AND TRY OUT')}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
