import { useEffect, useState, type FormEvent } from 'react';
import type { Agent, AgentDefinition, ModelChoice, Schedule, Tier, TierChoice } from '../../shared/types';
import { api, ApiError } from '../api';
import { centsToInput, parseEurToCents } from '../numbers';
import { Head } from './common';
import { fmtDateTime } from '../when';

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

const TIER_LABEL: Record<Tier, string> = { small: 'Klasse klein', medium: 'Klasse mittel', large: 'Klasse groß' };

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
  const [once, setOnce] = useState(initial.kind === 'once' ? fmtDateTime(initial.at).replace(' ', 'T') : '');
  // "module/action", e.g. "support-tickets/ticket.created".
  const [onEvent, setOnEvent] = useState(initial.kind === 'event' ? `${initial.module}/${initial.action}` : '');
  const [events, setEvents] = useState<Awaited<ReturnType<typeof api.events>> | null>(null);
  const [tools, setTools] = useState<string[]>(start?.tools ?? []);
  // "Umsetzung prüfen" (server/checks.ts): a preview and steps make it a check agent.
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
        const preset = r.tiers.find((t) => t.tier === 'small') ?? r.tiers[0];
        setChoice((c) => c ?? (preset ? `tier:${preset.tier}` : r.models[0] ? `model:${r.models[0].id}` : null));
      })
      .catch((err) => (err instanceof ApiError && err.status === 401 ? onAuthLost() : setError(err instanceof ApiError ? err.message : 'Modelle nicht abrufbar')));
    api
      .events()
      .then(setEvents)
      .catch(() => setEvents({ available: false, sources: [] }));
    api
      .actions()
      .then(setActions)
      .catch(() => setActions({ available: false, actions: [], problems: ['Die Aktionen konnten nicht geladen werden'] }));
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
      if (err instanceof ApiError && err.details.length) setErrors(Object.fromEntries(err.details.map((d) => [d.field.split('.')[0]!, d.message])));
      setError(err instanceof ApiError ? err.message : 'Speichern fehlgeschlagen');
    }
  }

  const local =
    (choice?.startsWith('tier:') ? tiers.find((t) => `tier:${t.tier}` === choice)?.local : models.find((m) => `model:${m.id}` === choice)?.local) === true;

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
        ← ZURÜCK
      </button>
      <Head eyebrow={agent ? `AGENT ${agent.id} · VERSION ${agent.version}` : 'NEUER AGENT'} title={agent ? agent.title : 'Neuer Agent'} />
      {draft && !agent && <div className="notice">Entwurf aus dem Gespräch. Gespeichert wird erst, was du hier prüfst und bestätigst.</div>}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {demo && <div className="notice">Keine KI-Plattform verbunden: Agenten laufen mit dem Demo-Modell, das ohne KI eine Beispielantwort schreibt.</div>}
      <form className="form" onSubmit={(e) => void save(e)}>
        {field('title', 'Titel', <input className="field__input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />)}
        {field(
          'goal',
          'Ziel',
          <textarea className="field__input" rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />,
          'Ein Satz: was danach anders sein soll. Entscheidungen über Menschen (Einstellung, Kündigung, Bewertung) trifft kein Agent.',
        )}
        {field(
          'check',
          'Umsetzung prüfen',
          <label className="mono">
            <input type="checkbox" checked={checking} onChange={(e) => setChecking(e.target.checked)} /> Prüf-Agent: geht Schritte auf einer Vorschau durch und schreibt ein Prüfprotokoll mit Bildschirmfotos
          </label>,
          'Braucht die Browser-Aktionen (mit Bildschirmfoto). Die Vorschau-Adresse muss in der Freigabe des Browsers stehen.',
        )}
        {checking && field('check.preview_url', 'Vorschau-Adresse', <input className="field__input" value={preview} placeholder="http://vorschau.firma.internal:3000/" onChange={(e) => setPreview(e.target.value)} />)}
        {checking &&
          field(
            'check.steps',
            'Prüfschritte',
            <textarea className="field__input" rows={6} value={steps} placeholder={'Als Testkunde anmelden\nAngebot anlegen\nPDF öffnen — Summe muss 1.234,00 € sein'} onChange={(e) => setSteps(e.target.value)} />,
            'Ein Schritt je Zeile, in Alltagssprache. Jeder bekommt bestanden / nicht bestanden / nicht prüfbar mit Bildschirmfoto.',
          )}
        {field('instructions', 'Anweisungen', <textarea className="field__input" rows={5} value={instructions} onChange={(e) => setInstructions(e.target.value)} />, 'Wie der Agent vorgehen soll — optional.')}
        {field(
          'model_id',
          'Modell',
          <select className="field__input" value={choice ?? ''} onChange={(e) => setChoice(e.target.value)}>
            {tiers.length > 0 && (
              <optgroup label="Klasse — die Administration legt die Modelle fest">
                {tiers.map((t) => (
                  <option key={t.tier} value={`tier:${t.tier}`}>
                    {TIER_LABEL[t.tier]} ({t.models.join(', ')}){t.local ? ' — auf eigenem Server' : ''}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Ein bestimmtes Modell">
              {models.map((m) => (
                <option key={m.id} value={`model:${m.id}`}>
                  {m.label}
                  {m.personal_data ? '' : ' — keine personenbezogenen Daten'}
                </option>
              ))}
            </optgroup>
          </select>,
          local
            ? 'Läuft auf dem eigenen Server: kostet nichts pro Lauf, braucht aber Sekunden bis Minuten je Schritt. Am besten mit wenigen Aktionen und nachts geplant.'
            : 'Nur Modelle, die die Administration freigegeben hat. Eine Klasse bleibt gültig, wenn die Administration das Modell dahinter tauscht.',
        )}
        {local && tools.length > LOCAL_TOOLS_HINT && (
          <div className="notice">
            {tools.length} Aktionen für ein Modell auf dem eigenen Server: ab etwa {LOCAL_TOOLS_HINT} wählt es öfter die falsche. Lass nur die Aktionen an, die dieser Agent wirklich braucht.
          </div>
        )}
        {field(
          'tools',
          'Aktionen',
          <div className="actions">
            {actions && !actions.available && <span className="field__hint">Keine Module angebunden — dafür braucht es PS-01 und die Adressen der Module.</span>}
            {actions?.available && actions.actions.length === 0 && actions.problems.length === 0 && (
              <span className="field__hint">Noch keine Aktionen: die Administration schaltet Module für Agenten einzeln frei (Konnektoren → Module für Agenten).</span>
            )}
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
                      {/* Never done by the agent itself: it becomes a proposal its person approves. */}
                      {a.access === 'write' && <span className="badge badge--run-queued mono" title="Der Agent schlägt es nur vor; ausgeführt wird es erst nach Ihrer Freigabe.">schlägt vor</span>}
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
            <select aria-label="Zeitplan" className="field__input" value={kind} onChange={(e) => setKind(e.target.value as Schedule['kind'])}>
              <option value="manual">Nur von Hand</option>
              <option value="once">Einmal</option>
              <option value="cron">Wiederkehrend (Cron)</option>
              {(events?.available || kind === 'event') && <option value="event">Bei einem Ereignis</option>}
            </select>
            {kind === 'once' && <input aria-label="Zeitpunkt" className="field__input" type="datetime-local" value={once} onChange={(e) => setOnce(e.target.value)} />}
            {kind === 'cron' && <input aria-label="Cron-Ausdruck" className="field__input mono" value={cron} onChange={(e) => setCron(e.target.value)} />}
            {kind === 'event' && (
              <select aria-label="Ereignis" className="field__input" value={onEvent} onChange={(e) => setOnEvent(e.target.value)}>
                <option value="">— Ereignis wählen —</option>
                {events?.sources.map((s) => (
                  <optgroup key={s.slug} label={s.label}>
                    {s.events.map((ev) => (
                      <option key={ev.action} value={`${s.slug}/${ev.action}`}>
                        {ev.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            )}
          </div>,
          kind === 'cron'
            ? local
              ? 'Minute Stunde Tag Monat Wochentag, mit Zeitzone davor. Auf dem eigenen Server am besten nachts (etwa CRON_TZ=Europe/Vienna 0 2 * * 1-5): dann wartet niemand hinter dem Agenten.'
              : 'Minute Stunde Tag Monat Wochentag, mit Zeitzone davor. Höchstens alle 15 Minuten.'
            : kind === 'event'
              ? 'Der Agent startet, wenn das im Modul passiert, und liest den Datensatz mit seinen Aktionen — wählen Sie dafür eine Aktion dieses Moduls. Höchstens 20 Läufe am Tag.'
              : undefined,
        )}
        <div className="form__actions">
          <button className="btn btn--primary" type="submit" disabled={title.trim() === '' || goal.trim() === '' || choice === null}>
            {agent ? 'NEUE VERSION SPEICHERN' : 'AGENT ANLEGEN'}
          </button>
          {!agent && (
            <button className="btn" type="submit" data-trial="yes" disabled={title.trim() === '' || goal.trim() === '' || choice === null}>
              ANLEGEN &amp; PROBELAUF
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
