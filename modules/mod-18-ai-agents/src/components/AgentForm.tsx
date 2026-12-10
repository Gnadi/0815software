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
/** What the interview proposed: it only fills the form, the person saves it. */
export type Draft = Pick<AgentDefinition, 'title' | 'goal' | 'instructions' | 'tools' | 'run_budget_cents' | 'default_schedule'>;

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
  const [demo, setDemo] = useState(false);
  const [title, setTitle] = useState(start?.title ?? '');
  const [goal, setGoal] = useState(start?.goal ?? '');
  const [instructions, setInstructions] = useState(start?.instructions ?? '');
  const [modelId, setModelId] = useState<number | null>(agent?.model_id ?? null);
  const [budget, setBudget] = useState(start?.run_budget_cents == null ? '' : String(start.run_budget_cents / 100));
  const initial = start?.default_schedule ?? { kind: 'manual' };
  const [kind, setKind] = useState<Schedule['kind']>(initial.kind);
  const [cron, setCron] = useState(initial.kind === 'cron' ? initial.cron : 'CRON_TZ=Europe/Vienna 45 7 * * 1-5');
  const [once, setOnce] = useState(initial.kind === 'once' ? initial.at.slice(0, 16) : '');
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
        setDemo(r.demo);
        setModelId((m) => m ?? r.models[0]?.id ?? null);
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
      model_id: modelId ?? -1,
      tools,
      run_budget_cents: budget.trim() === '' ? null : Math.round(Number(budget.replace(',', '.')) * 100),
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
      <button className="backlink mono" onClick={() => onDone({ saved: false })}>
        ← ZURÜCK
      </button>
      <Head eyebrow={agent ? `AGENT ${agent.id} · VERSION ${agent.version}` : 'NEUER AGENT'} title={agent ? agent.title : 'Neuer Agent'} />
      {draft && !agent && <div className="notice">Entwurf aus dem Gespräch. Gespeichert wird erst, was du hier prüfst und bestätigst.</div>}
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
            <select className="field__input" value={kind} onChange={(e) => setKind(e.target.value as Schedule['kind'])}>
              <option value="manual">Nur von Hand</option>
              <option value="once">Einmal</option>
              <option value="cron">Wiederkehrend (Cron)</option>
              {(events?.available || kind === 'event') && <option value="event">Bei einem Ereignis</option>}
            </select>
            {kind === 'once' && <input className="field__input" type="datetime-local" value={once} onChange={(e) => setOnce(e.target.value)} />}
            {kind === 'cron' && <input className="field__input mono" value={cron} onChange={(e) => setCron(e.target.value)} />}
            {kind === 'event' && (
              <select className="field__input" value={onEvent} onChange={(e) => setOnEvent(e.target.value)}>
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
            ? 'Minute Stunde Tag Monat Wochentag, mit Zeitzone davor. Höchstens alle 15 Minuten.'
            : kind === 'event'
              ? 'Der Agent startet, wenn das im Modul passiert, und liest den Datensatz mit seinen Aktionen — wählen Sie dafür eine Aktion dieses Moduls. Höchstens 20 Läufe am Tag.'
              : undefined,
        )}
        <div className="form__actions">
          <button className="btn btn--primary" type="submit" disabled={title.trim() === '' || goal.trim() === '' || modelId === null}>
            {agent ? 'NEUE VERSION SPEICHERN' : 'AGENT ANLEGEN'}
          </button>
          {!agent && (
            <button className="btn" type="submit" data-trial="yes" disabled={title.trim() === '' || goal.trim() === '' || modelId === null}>
              ANLEGEN &amp; PROBELAUF
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
