import { useEffect, useState, type FormEvent } from 'react';
import type { Agent, AgentDefinition, ModelChoice, Schedule } from '../../shared/types';
import { api, ApiError } from '../api';
import { Head } from './common';

/**
 * Create or change an agent. Saving is the confirmation: what the server
 * stores is exactly what this form sends, checked there (invariant 9). A
 * change makes a new version; people who use a published agent keep theirs
 * until they take the new one.
 */
export function AgentForm({ agent, onDone, onAuthLost }: { agent: Agent | null; onDone: (saved: boolean) => void; onAuthLost: () => void }) {
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [demo, setDemo] = useState(false);
  const [title, setTitle] = useState(agent?.title ?? '');
  const [goal, setGoal] = useState(agent?.goal ?? '');
  const [instructions, setInstructions] = useState(agent?.instructions ?? '');
  const [modelId, setModelId] = useState<number | null>(agent?.model_id ?? null);
  const [budget, setBudget] = useState(agent?.run_budget_cents === null || agent === null ? '' : String(agent.run_budget_cents / 100));
  const initial = agent?.default_schedule ?? { kind: 'manual' };
  const [kind, setKind] = useState<Schedule['kind']>(initial.kind);
  const [cron, setCron] = useState(initial.kind === 'cron' ? initial.cron : 'CRON_TZ=Europe/Vienna 45 7 * * 1-5');
  const [once, setOnce] = useState(initial.kind === 'once' ? initial.at.slice(0, 16) : '');
  const [tools, setTools] = useState<string[]>(agent?.tools ?? []);
  const [actions, setActions] = useState<Awaited<ReturnType<typeof api.actions>> | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .models()
      .then((r) => {
        setModels(r.models);
        setDemo(r.demo);
        setModelId((m) => m ?? r.models[0]?.id ?? null);
      })
      .catch((err) => (err instanceof ApiError && err.status === 401 ? onAuthLost() : setError(err instanceof ApiError ? err.message : 'Modelle nicht abrufbar')));
    api
      .actions()
      .then(setActions)
      .catch(() => setActions({ available: false, actions: [], problems: ['Die Aktionen konnten nicht geladen werden'] }));
  }, [onAuthLost]);

  const modules = [...new Set((actions?.actions ?? []).map((a) => a.module_label))];

  async function save(event: FormEvent) {
    event.preventDefault();
    setErrors({});
    setError('');
    const schedule: Schedule = kind === 'manual' ? { kind } : kind === 'once' ? { kind, at: once ? new Date(once).toISOString() : '' } : { kind, cron };
    const def: AgentDefinition = {
      title,
      goal,
      instructions,
      model_id: modelId ?? -1,
      tools,
      run_budget_cents: budget.trim() === '' ? null : Math.round(Number(budget.replace(',', '.')) * 100),
      default_schedule: schedule,
    };
    try {
      if (agent) await api.updateAgent(agent.id, def);
      else await api.createAgent(def);
      onDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      if (err instanceof ApiError && err.details.length) setErrors(Object.fromEntries(err.details.map((d) => [d.field, d.message])));
      setError(err instanceof ApiError ? err.message : 'Speichern fehlgeschlagen');
    }
  }

  const field = (name: string, label: string, input: React.ReactNode, hint?: string) => (
    <label className="field">
      <span className="field__label mono">{label}</span>
      {input}
      {hint && <span className="field__hint">{hint}</span>}
      {errors[name] && <span className="field__error mono">{errors[name]}</span>}
    </label>
  );

  return (
    <section>
      <button className="backlink mono" onClick={() => onDone(false)}>
        ← ZURÜCK
      </button>
      <Head eyebrow={agent ? `AGENT ${agent.id} · VERSION ${agent.version}` : 'NEUER AGENT'} title={agent ? agent.title : 'Neuer Agent'} />
      {error && <div className="resource__error mono">{error}</div>}
      {demo && <div className="notice">Keine KI-Plattform verbunden: Agenten laufen mit dem Demo-Modell, das ohne KI eine Beispielantwort schreibt.</div>}
      <form className="form" onSubmit={(e) => void save(e)}>
        {field('title', 'Titel', <input className="field__input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />)}
        {field(
          'goal',
          'Ziel',
          <textarea className="field__input" rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />,
          'Ein Satz: was danach anders sein soll. Entscheidungen über Menschen (Einstellung, Kündigung, Bewertung) trifft kein Agent.',
        )}
        {field('instructions', 'Anweisungen', <textarea className="field__input" rows={5} value={instructions} onChange={(e) => setInstructions(e.target.value)} />, 'Wie der Agent vorgehen soll — optional.')}
        {field(
          'model_id',
          'Modell',
          <select className="field__input" value={modelId ?? ''} onChange={(e) => setModelId(Number(e.target.value))}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.personal_data ? '' : ' — keine personenbezogenen Daten'}
              </option>
            ))}
          </select>,
          'Nur Modelle, die die Administration freigegeben hat.',
        )}
        {field(
          'tools',
          'Aktionen',
          <div className="actions">
            {actions && !actions.available && <span className="field__hint">Keine Module angebunden — dafür braucht es PS-01 und die Adressen der Module.</span>}
            {actions?.problems.map((p) => (
              <span key={p} className="field__hint">
                {p}
              </span>
            ))}
            {modules.map((label) => (
              <fieldset key={label} className="actions__module">
                <legend className="mono">{label}</legend>
                {actions!.actions
                  .filter((a) => a.module_label === label)
                  .map((a) => (
                    <label key={a.name} className="actions__item" title={a.description}>
                      <input
                        type="checkbox"
                        checked={tools.includes(a.name)}
                        onChange={(e) => setTools((t) => (e.target.checked ? [...t, a.name] : t.filter((x) => x !== a.name)))}
                      />
                      <span>{a.title}</span>
                    </label>
                  ))}
              </fieldset>
            ))}
            {tools
              .filter((t) => actions && !actions.actions.some((a) => a.name === t))
              .map((t) => (
                <span key={t} className="field__hint">
                  {t} steht dir gerade nicht zur Verfügung.
                </span>
              ))}
          </div>,
          'Nur lesend: der Agent sieht, was du im jeweiligen Modul sehen darfst — nicht mehr.',
        )}
        {field('run_budget_cents', 'Höchstkosten je Lauf (€)', <input className="field__input" inputMode="decimal" value={budget} placeholder="ohne eigene Grenze" onChange={(e) => setBudget(e.target.value)} />)}
        {field(
          'default_schedule',
          'Zeitplan',
          <div className="schedule">
            <select className="field__input" value={kind} onChange={(e) => setKind(e.target.value as Schedule['kind'])}>
              <option value="manual">Nur von Hand</option>
              <option value="once">Einmal</option>
              <option value="cron">Wiederkehrend (Cron)</option>
            </select>
            {kind === 'once' && <input className="field__input" type="datetime-local" value={once} onChange={(e) => setOnce(e.target.value)} />}
            {kind === 'cron' && <input className="field__input mono" value={cron} onChange={(e) => setCron(e.target.value)} />}
          </div>,
          kind === 'cron' ? 'Minute Stunde Tag Monat Wochentag, mit Zeitzone davor. Höchstens alle 15 Minuten.' : undefined,
        )}
        <div className="form__actions">
          <button className="btn btn--primary" type="submit" disabled={title.trim() === '' || goal.trim() === '' || modelId === null}>
            {agent ? 'NEUE VERSION SPEICHERN' : 'AGENT ANLEGEN'}
          </button>
        </div>
      </form>
    </section>
  );
}
