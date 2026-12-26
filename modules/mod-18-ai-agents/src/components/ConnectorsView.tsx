import { useCallback, useEffect, useState } from 'react';
import { useCan } from '../access';
import { api, type AgentModule, type ConnectorAction, type ConnectorFull, type ConnectorPublic, type ConnectorStatus } from '../api';
import { decimalText, parseDecimal } from '../numbers';
import { Head, makeGuard, when } from './common';

/**
 * Connectors outside the stack (server/connector-admin.ts, PS-05): everyone
 * sees what is approved, connects their own account and may request one;
 * only the admin (`manage`) sets a connector up, reads and tries its actions,
 * approves a version and withdraws it.
 */

const STATUS: Record<ConnectorStatus, string> = {
  requested: 'ANGEFRAGT',
  draft: 'IN EINRICHTUNG',
  active: 'FREIGEGEBEN',
  changed: 'ÄNDERUNG WARTET AUF PRÜFUNG',
  withdrawn: 'ZURÜCKGEZOGEN',
};

const KINDS = [
  { value: 'm365_graph', label: 'Microsoft 365 (Graph)' },
  { value: 'workiq', label: 'Microsoft 365 (Work IQ)' },
  { value: 'web', label: 'Web (suchen und lesen)' },
  { value: 'browser', label: 'Browser (sichtbar, mit Anmeldung durch die Person)' },
  { value: 'mcp', label: 'MCP-Server' },
] as const;

const kindLabel = (c: { kind: string; template: string | null }) =>
  c.template === 'workiq' ? 'Microsoft 365 (Work IQ)' : c.kind === 'm365_graph' ? 'Microsoft 365 (Graph)' : c.kind === 'web' ? 'Web' : c.kind === 'browser' ? 'Browser' : 'MCP-Server';
const defaultName = (kind: string) => (kind === 'mcp' ? '' : kind === 'web' ? 'Web' : kind === 'browser' ? 'Browser' : 'Microsoft 365');
const sites = (raw: string) => raw.split(/[\s,]+/).filter(Boolean);

function Badge({ status }: { status: ConnectorStatus }) {
  return <span className={`badge badge--connector-${status} mono`}>{STATUS[status]}</span>;
}

/** The outcome of a sign-in, from the address PS-05 sent the browser back to. */
function signInOutcome(): string | null {
  const q = new URLSearchParams(window.location.search);
  if (!q.has('connector')) return null;
  const message = q.get('connected') === '1' ? 'Konto verbunden.' : `Anmeldung fehlgeschlagen: ${q.get('error') ?? 'unbekannt'}`;
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.hash);
  return message;
}

export function ConnectorsView({ me, onAuthLost }: { me: string; onAuthLost: () => void }) {
  const [list, setList] = useState<{ available: boolean; manage?: boolean; connectors: (ConnectorFull | ConnectorPublic)[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<string | null>(signInOutcome);
  const [open, setOpen] = useState<number | null>(null);
  const [ask, setAsk] = useState({ kind: 'm365_graph' as (typeof KINDS)[number]['value'], name: 'Microsoft 365', reason: '' });
  const canEdit = useCan('edit');

  const reload = useCallback(async () => setList(await api.connectors()), []);
  const guard = makeGuard(onAuthLost, setError, reload);
  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!list) return null;
  const connect = (id: number) => void guard(async () => (window.location.href = (await api.connectAccount(id)).authorize_url));

  return (
    <section>
      <AgentModules onAuthLost={onAuthLost} />
      <Head eyebrow="AUSSERHALB DES STACKS" title="Konnektoren" />
      <p className="resource__desc">
        Microsoft 365 und andere Systeme, die Agenten lesen dürfen. Jeder Konnektor wird von der Administration geprüft und in einer festen Fassung freigegeben; ändert der Anbieter
        etwas, wird er gesperrt, bis die Änderung geprüft ist. Agenten nutzen ihn immer mit deinem eigenen Konto.
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {notice && (
        <div className="notice">
          {notice}{' '}
          <button className="rowbtn mono" onClick={() => setNotice(null)}>
            OK
          </button>
        </div>
      )}
      {!list.available && <div className="notice">Kein Konnektor-Gateway angebunden — dafür braucht es PS-05 (INTEGRATION_URL).</div>}

      {list.available && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Konnektor</th>
                <th>Art</th>
                <th>Status</th>
                <th>Aktionen</th>
                <th>Mein Konto</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.connectors.length === 0 && (
                <tr>
                  <td className="table__empty" colSpan={6}>
                    Noch kein Konnektor.
                  </td>
                </tr>
              )}
              {list.connectors.map((c) => {
                const full = 'settings' in c ? c : null;
                const mode = full ? full.settings.auth_mode : (c as ConnectorPublic).auth_mode;
                const mineConnected = full ? full.accounts.some((a) => a.person === me) : (c as ConnectorPublic).my_account;
                const actions = full ? (full.version?.definition.actions.length ?? 0) : (c as ConnectorPublic).actions.length;
                return (
                  <tr key={c.id}>
                    <td>
                      {c.name}
                      <div className="note-cell mono">{c.prefix}.…</div>
                    </td>
                    <td>{kindLabel(c)}</td>
                    <td>
                      <Badge status={c.status} />
                    </td>
                    <td className="mono">{actions}</td>
                    <td>
                      {mode !== 'person' ? (
                        <span className="field__hint">{mode === 'company' ? 'Firmenzugang' : 'ohne Anmeldung'}</span>
                      ) : mineConnected ? (
                        <>
                          verbunden{' '}
                          <button className="rowbtn rowbtn--danger mono" onClick={() => void guard(() => api.disconnectAccount(c.id))}>
                            TRENNEN
                          </button>
                        </>
                      ) : c.status === 'active' || (full && c.status === 'draft') ? (
                        <button className="rowbtn mono" onClick={() => connect(c.id)}>
                          VERBINDEN
                        </button>
                      ) : (
                        <span className="field__hint">—</span>
                      )}
                    </td>
                    <td className="table__rowactions">
                      {list.manage && (
                        <button className="rowbtn mono" onClick={() => setOpen(open === c.id ? null : c.id)}>
                          {open === c.id ? 'SCHLIESSEN' : 'EINRICHTEN'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {list.manage && open !== null && <ConnectorSetup key={open} id={open} onAuthLost={onAuthLost} onChanged={reload} connect={connect} />}

      {list.available && canEdit && (
        <>
          <h3 className="section-title mono">KONNEKTOR ANFRAGEN</h3>
          <p className="resource__desc">Fehlt eine Datenquelle? Die Anfrage geht an die Administration — ohne Zugangsdaten. Sie richtet ihn ein und gibt ihn frei.</p>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void guard(async () => {
                await api.requestConnector({ name: ask.name, kind: ask.kind === 'workiq' ? 'mcp' : ask.kind, template: ask.kind === 'workiq' ? 'workiq' : undefined, reason: ask.reason });
                setAsk({ ...ask, reason: '' });
                setNotice('Angefragt — die Administration ist informiert.');
              });
            }}
          >
            <select aria-label="Art der Verbindung" className="field__input" value={ask.kind} onChange={(e) => setAsk({ ...ask, kind: e.target.value as typeof ask.kind, name: defaultName(e.target.value) })}>
              {KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
            <input aria-label="Name" className="field__input" placeholder="Name, z. B. Business Central" value={ask.name} onChange={(e) => setAsk({ ...ask, name: e.target.value })} />
            <input aria-label="Wofür?" className="field__input" placeholder="Wofür?" value={ask.reason} onChange={(e) => setAsk({ ...ask, reason: e.target.value })} />
            <button className="btn" type="submit" disabled={!ask.name.trim()}>
              ANFRAGEN
            </button>
          </form>
        </>
      )}
      {list.manage && list.connectors.some((c) => c.kind === 'browser') && <LoginSites onAuthLost={onAuthLost} />}
    </section>
  );
}

/**
 * The 0815 modules agents may use. Nothing is on until the admin switches a
 * module on here — deliberately, one by one; off again takes effect at a
 * running agent's next step. Everyone sees the list: it explains a missing action.
 */
function AgentModules({ onAuthLost }: { onAuthLost: () => void }) {
  const [modules, setModules] = useState<AgentModule[] | null>(null);
  const [error, setError] = useState('');
  const manage = useCan('manage');
  const reload = useCallback(async () => setModules((await api.agentModules()).modules), []);
  const guard = makeGuard(onAuthLost, setError, reload);
  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!modules || modules.length === 0) return null;
  const flip = (m: AgentModule) => {
    const question = m.enabled
      ? `${m.label} für Agenten ausschalten? Laufende Agenten verlieren den Zugriff beim nächsten Schritt.`
      : `${m.label} für Agenten einschalten? Agenten lesen dort dann mit den Rechten der Person, für die sie laufen.`;
    if (window.confirm(question)) void guard(() => api.setAgentModule(m.slug, !m.enabled));
  };
  return (
    <>
      <Head eyebrow="IM STACK" title="Module für Agenten" />
      <p className="resource__desc">
        Welche 0815-Module Agenten lesen dürfen. Jedes Modul ist aus, bis die Administration es hier bewusst einschaltet; zusätzlich muss im Modul selbst der KI-Zugang an sein.
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {manage && modules.every((m) => !m.enabled) && <div className="notice">Noch kein Modul ist für Agenten freigeschaltet — Agenten können bisher nur Konnektoren nutzen.</div>}
      <ul className="plain-list">
        {modules.map((m) => (
          <li key={m.slug}>
            <strong>{m.label}</strong> · {m.enabled ? `an (${m.enabled_by}, ${when(m.enabled_at!)})` : 'aus'}{' '}
            {manage && (
              <button className={`rowbtn mono${m.enabled ? ' rowbtn--danger' : ''}`} onClick={() => flip(m)}>
                {m.enabled ? 'AUSSCHALTEN' : 'EINSCHALTEN'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Sign-in websites people confirmed for themselves (where a browser
 * connector allows that), and blocking one: its confirmations go and nobody
 * can confirm it again — AI-AGENTS-BROWSER § 6.
 */
function LoginSites({ onAuthLost }: { onAuthLost: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.loginSites>> | null>(null);
  const [error, setError] = useState('');
  const [host, setHost] = useState('');
  const reload = useCallback(async () => setData(await api.loginSites()), []);
  const guard = makeGuard(onAuthLost, setError, reload);
  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!data?.available) return null;
  const block = (h: string) => window.confirm(`Anmelden bei ${h} sperren? Bestehende Bestätigungen fallen weg, und niemand kann die Website wieder selbst bestätigen.`) && void guard(() => api.blockLoginSite(h));
  return (
    <>
      <h3 className="section-title mono">SELBST BESTÄTIGTE ANMELDE-WEBSITES</h3>
      <p className="resource__desc">Websites außerhalb der Login-Liste, auf denen sich jemand für seinen Agenten angemeldet hat. Lesen bleibt, wie die Regel es sagt; gesperrt wird nur das Anmelden.</p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <ul className="plain-list">
        {data.confirmed.length === 0 && <li className="table__empty">Keine.</li>}
        {data.confirmed.map((c) => (
          <li key={`${c.person}|${c.host}`}>
            <span className="mono">{c.host}</span> · {c.person} · {when(c.confirmed_at)}{' '}
            <button className="rowbtn rowbtn--danger mono" onClick={() => block(c.host)}>
              SPERREN
            </button>
          </li>
        ))}
      </ul>
      <h4 className="mono">GESPERRT</h4>
      <ul className="plain-list">
        {data.blocked.length === 0 && <li className="table__empty">Keine.</li>}
        {data.blocked.map((b) => (
          <li key={b.host}>
            <span className="mono">{b.host}</span> · von {b.blocked_by}, {when(b.blocked_at)}{' '}
            <button className="rowbtn mono" onClick={() => void guard(() => api.unblockLoginSite(b.host))}>
              ENTSPERREN
            </button>
          </li>
        ))}
      </ul>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          block(host.trim().toLowerCase());
          setHost('');
        }}
      >
        <input aria-label="Website" className="field__input mono" placeholder="website.example" value={host} onChange={(e) => setHost(e.target.value)} />
        <button className="btn" type="submit" disabled={!host.includes('.')}>
          SPERREN
        </button>
      </form>
    </>
  );
}

interface Pick {
  on: boolean;
  access: 'read' | 'write';
  description: string;
  reviewed: boolean;
}

/** The admin's side: set up, read the offer, try, approve one version, withdraw. */
function ConnectorSetup({ id, onAuthLost, onChanged, connect }: { id: number; onAuthLost: () => void; onChanged: () => Promise<void>; connect: (id: number) => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.connector>> | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [trial, setTrial] = useState<{ action: string; args: string; result: string } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const d = await api.connector(id);
    setData(d);
    const c = d.connector;
    setForm({
      url: c.settings.url ?? '',
      auth_mode: c.settings.auth_mode,
      tenant: c.settings.tenant ?? '',
      client_id: c.settings.client_id ?? '',
      secret: '',
      allowed_people: (c.settings.allowed_people ?? []).join(', '),
      daily_limit: String(c.settings.daily_limit),
      search_provider: c.settings.search_provider ?? '',
      search_price_cents: decimalText((c.settings.search_price_microcents ?? 500_000) / 1_000_000),
      site_rule: c.settings.site_rule ?? 'public',
      allowed_sites: (c.settings.allowed_sites ?? []).join('\n'),
      blocked_sites: (c.settings.blocked_sites ?? []).join('\n'),
      with_company_data: c.settings.with_company_data ? 'yes' : 'no',
      login_sites: (c.settings.login_sites ?? []).join('\n'),
      self_confirm_logins: c.settings.self_confirm_logins ? 'yes' : 'no',
      preview_sites: (c.settings.preview_sites ?? []).join('\n'),
    });
    // The offer, pre-set from the approved version where there is one.
    const approved = new Map((c.version?.definition.actions ?? []).map((a) => [a.name, a]));
    setPicks(
      Object.fromEntries(
        (c.discovered ?? []).map((a) => {
          const was = approved.get(a.name);
          return [a.name, { on: was !== undefined, access: was?.access ?? a.access, description: was?.description ?? a.description, reviewed: was?.reviewed_read === true }];
        }),
      ),
    );
    await onChanged();
  }, [id, onChanged]);
  const guard = makeGuard(onAuthLost, setError, load);
  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!data) return null;
  const c = data.connector;
  const microsoft = c.prefix === 'm365';
  const generic = c.kind === 'mcp' && c.template === null;
  const browser = c.kind === 'browser';
  // The browser has the web's site rule, without searching, plus the login list.
  const web = c.kind === 'web' || browser;
  const search = c.kind === 'web';

  const save = () =>
    void guard(() => {
      const change: Record<string, unknown> = { daily_limit: Number(form.daily_limit) };
      if (generic) Object.assign(change, { url: form.url, auth_mode: form.auth_mode, client_id: form.client_id || null });
      if (microsoft) Object.assign(change, { tenant: form.tenant || null, client_id: form.client_id || null });
      if (search)
        Object.assign(change, {
          search_provider: form.search_provider || null,
          search_price_microcents: Math.round((parseDecimal(form.search_price_cents) ?? -1) * 1_000_000),
        });
      if (browser) Object.assign(change, { login_sites: sites(form.login_sites), self_confirm_logins: form.self_confirm_logins === 'yes', preview_sites: sites(form.preview_sites ?? '') });
      if (web)
        Object.assign(change, {
          site_rule: form.site_rule,
          allowed_sites: sites(form.allowed_sites),
          blocked_sites: sites(form.blocked_sites),
          with_company_data: form.with_company_data === 'yes',
        });
      if (form.auth_mode === 'company') change.allowed_people = form.allowed_people.split(/[\s,]+/).filter(Boolean);
      if (form.secret) change.secret = form.secret;
      return api.configureConnector(id, change);
    });

  const chosen = Object.entries(picks).filter(([, p]) => p.on);
  const approve = () => {
    const lines = chosen.map(([name, p]) => `• ${name} — ${p.access === 'read' ? 'liest' : 'schreibt (erst mit Vorschlägen nutzbar)'}`).join('\n');
    // The rule is part of the version: the confirmation says which one is approved.
    const rule = web
      ? `\n\nWebsites: ${form.site_rule === 'list' ? `nur die Liste (${sites(form.allowed_sites).length})` : `alle öffentlichen${sites(form.blocked_sites).length ? `, ohne ${sites(form.blocked_sites).length} gesperrte` : ''}`}.` +
        `\nLäufe mit Firmendaten: ${form.with_company_data === 'yes' ? 'nur die Liste, ohne Suche' : 'kein Web'}.` +
        (browser
          ? `\nAnmelden (nur durch die Person selbst): ${sites(form.login_sites).length ? sites(form.login_sites).join(', ') : 'nirgends'}${form.self_confirm_logins === 'yes' ? ' — weitere bestätigt die Person selbst' : ''}.` +
            (sites(form.preview_sites ?? '').length ? `\nVorschau-Adressen (auch im Firmennetz): ${sites(form.preview_sites ?? '').join(', ')}.` : '')
          : '')
      : '';
    if (!window.confirm(`Diese Fassung freigeben? Agenten dürfen dann:\n${lines}${rule}\n\nDas Modell liest nur die Beschreibungen, die hier stehen.`)) return;
    void guard(() => api.approveConnector(id, chosen.map(([name, p]) => ({ name, access: p.access, description: p.description, ...(p.reviewed ? { reviewed_read: true } : {}) }))));
  };

  const field = (key: string, label: string, input: React.ReactNode, hint?: string) => (
    <label className="field" key={key}>
      <span className="field__label mono">{label}</span>
      {input}
      {hint && <span className="field__hint">{hint}</span>}
    </label>
  );
  const textarea = (key: string, placeholder = '') => (
    <textarea className="field__input" rows={4} placeholder={placeholder} value={form[key] ?? ''} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
  );
  const text = (key: string, placeholder = '', type = 'text') => (
    <input className="field__input" type={type} placeholder={placeholder} value={form[key] ?? ''} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
  );

  return (
    <div className="connector-setup">
      <h3 className="section-title mono">
        {c.name} · <Badge status={c.status} />
      </h3>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {c.reason && (
        <p className="resource__desc">
          Angefragt von {c.requested_by}: „{c.reason}“
        </p>
      )}
      {c.status === 'changed' && <div className="notice">Der Anbieter hat etwas geändert, oder die Einrichtung wurde geändert. Lies das Angebot neu, prüfe den Unterschied und gib eine neue Fassung frei.</div>}

      <h4 className="mono">1 · EINRICHTUNG</h4>
      <div className="setup-grid">
        {generic && field('url', 'Adresse des MCP-Servers', text('url', 'https://…/mcp'))}
        {generic &&
          field(
            'auth_mode',
            'Anmeldung',
            <select className="field__input" value={form.auth_mode} onChange={(e) => setForm({ ...form, auth_mode: e.target.value })}>
              <option value="person">pro Person (OAuth)</option>
              <option value="company">Firmenzugang (Token)</option>
              <option value="none">ohne</option>
            </select>,
          )}
        {microsoft && field('tenant', 'Entra-Mandant', text('tenant', 'firma.onmicrosoft.com'))}
        {web &&
          field(
            'site_rule',
            'Welche Websites',
            <select className="field__input" value={form.site_rule} onChange={(e) => setForm({ ...form, site_rule: e.target.value })}>
              <option value="public">alle öffentlichen (mit Sperrliste) — für Recherche</option>
              <option value="list">nur die Liste</option>
            </select>,
            'Eine Regel, nicht jede Website einzeln. Private Adressen sind immer gesperrt.',
          )}
        {web && field('allowed_sites', 'Liste erlaubter Websites', textarea('allowed_sites', 'wko.at\nfoerderportal.at'), 'Eine je Zeile; gilt auch für Unterseiten (portal.wko.at).')}
        {web && form.site_rule === 'public' && field('blocked_sites', 'Sperrliste', textarea('blocked_sites', 'casino.example'))}
        {web &&
          field(
            'with_company_data',
            'Läufe, die auch Firmendaten lesen',
            <select className="field__input" value={form.with_company_data} onChange={(e) => setForm({ ...form, with_company_data: e.target.value })}>
              <option value="no">lesen kein Web</option>
              <option value="yes">lesen nur die Liste, ohne Suche</option>
            </select>,
            'Sonst könnte eine Webseite den Agenten dazu bringen, Firmendaten in eine Adresse oder Suche zu packen.',
          )}
        {browser &&
          field(
            'login_sites',
            'Anmelde-Websites',
            textarea('login_sites', 'portal.wko.at\nfinanzonline.bmf.gv.at'),
            'Genau diese Adressen, eine je Zeile. Nur hier darf die Person den Browser übernehmen und sich anmelden — der Agent selbst nie. Sonst könnte eine nachgemachte Seite ein Passwort abgreifen.',
          )}
        {browser &&
          field(
            'preview_sites',
            'Vorschau-Adressen',
            textarea('preview_sites', 'http://vorschau.firma.internal:3000'),
            'Für Prüf-Agenten: genau diese Adressen (mit Port), eine je Zeile — auch im Firmennetz. Erreichbar nur, wenn sie auch beim Browser-Dienst eingetragen sind (BROWSER_PREVIEW_ORIGINS); sonst bleibt das Firmennetz gesperrt.',
          )}
        {browser &&
          field(
            'self_confirm_logins',
            'Andere Anmelde-Websites',
            <select className="field__input" value={form.self_confirm_logins} onChange={(e) => setForm({ ...form, self_confirm_logins: e.target.value })}>
              <option value="no">nicht erlaubt</option>
              <option value="yes">die Person bestätigt sie selbst (mit der echten Adresse vor Augen)</option>
            </select>,
          )}
        {search &&
          field(
            'search_provider',
            'Websuche',
            <select className="field__input" value={form.search_provider} onChange={(e) => setForm({ ...form, search_provider: e.target.value })}>
              <option value="">keine — nur Seiten lesen</option>
              <option value="brave">Brave Search API</option>
            </select>,
          )}
        {search && form.search_provider && field('secret', 'API-Schlüssel', text('secret', c.has_secret ? '•••••• (gespeichert — leer lassen)' : '', 'password'))}
        {search && form.search_provider && field('search_price_cents', 'Preis je Suche (Cent)', text('search_price_cents', '0,5'), 'Zählt in die Kosten des Laufs.')}
        {(microsoft || form.auth_mode === 'person') && field('client_id', 'App-ID (Client-ID)', text('client_id'), microsoft ? 'Die App-Registrierung der Firma in Entra.' : 'Leer: der Server nimmt die Client-Adresse von PS-05.')}
        {!web && (microsoft || form.auth_mode !== 'none') &&
          field('secret', form.auth_mode === 'company' ? 'Token' : 'App-Geheimnis', text('secret', c.has_secret ? '•••••• (gespeichert — leer lassen)' : '', 'password'))}
        {form.auth_mode === 'company' && field('allowed_people', 'Wer darf den Firmenzugang nutzen', text('allowed_people', 'anna@firma.at, ben@firma.at'), 'Bei jedem Aufruf geprüft.')}
        {field('daily_limit', 'Aufrufe pro Tag', text('daily_limit', '', 'number'), `Heute: ${c.calls_today}`)}
      </div>
      <button className="btn" onClick={save}>
        SPEICHERN
      </button>

      <h4 className="mono">2 · ANGEBOT LESEN UND AUSPROBIEREN</h4>
      <p className="resource__desc">
        {c.settings.auth_mode === 'person' && !c.accounts.some(() => true) ? 'Verbinde zuerst dein eigenes Konto — gelesen wird mit deinem Zugang. ' : ''}
        Gelesen am {when(c.discovered_at)}.
      </p>
      <div className="inline-form">
        {c.settings.auth_mode === 'person' && (
          <button className="btn btn--ghost" onClick={() => connect(id)}>
            MEIN KONTO VERBINDEN
          </button>
        )}
        <button className="btn" onClick={() => void guard(() => api.discoverConnector(id))}>
          ANGEBOT LESEN
        </button>
      </div>

      {c.discovered && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th />
                <th>Aktion</th>
                <th>Einstufung</th>
                <th>Text für das Modell</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {c.discovered.map((a: ConnectorAction) => {
                const p = picks[a.name] ?? { on: false, access: a.access, description: a.description, reviewed: false };
                const set = (change: Partial<Pick>) => setPicks({ ...picks, [a.name]: { ...p, ...change } });
                return (
                  <tr key={a.name}>
                    <td>
                      <input aria-label={`${a.name} erlauben`} type="checkbox" disabled={a.missing} checked={p.on} onChange={(e) => set({ on: e.target.checked })} />
                    </td>
                    <td>
                      <strong>
                        {c.prefix}.{a.name}
                      </strong>
                      <div className="note-cell">{a.title}</div>
                      {a.missing && <div className="field__error" role="alert">Der Server bietet {a.remote_tool} nicht an.</div>}
                    </td>
                    <td>
                      <select aria-label={`${a.name}: Zugriff`} className="field__input" value={p.access} onChange={(e) => set({ access: e.target.value as 'read' | 'write' })}>
                        <option value="read">liest</option>
                        <option value="write">schreibt</option>
                      </select>
                      {a.access === 'write' && p.access === 'read' && (
                        <label className="actions__item">
                          <input type="checkbox" checked={p.reviewed} onChange={(e) => set({ reviewed: e.target.checked })} />
                          <span>Geprüft: liest nur</span>
                        </label>
                      )}
                    </td>
                    <td>
                      <textarea aria-label={`${a.name}: Beschreibung`} className="field__input" rows={3} value={p.description} onChange={(e) => set({ description: e.target.value })} />
                    </td>
                    <td className="table__rowactions">
                      {a.access === 'read' && !a.missing && (
                        <button className="rowbtn mono" onClick={() => setTrial({ action: a.name, args: '{}', result: '' })}>
                          TESTEN
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {trial && (
        <div className="notice">
          <strong className="mono">TEST: {trial.action}</strong>
          <textarea aria-label="Eingaben für den Test (JSON)" className="field__input mono" rows={3} value={trial.args} onChange={(e) => setTrial({ ...trial, args: e.target.value })} />
          <button
            className="btn"
            onClick={() =>
              void guard(async () => {
                let args: Record<string, unknown>;
                try {
                  args = JSON.parse(trial.args) as Record<string, unknown>;
                } catch {
                  throw new Error('Die Argumente sind kein JSON');
                }
                const out = await api.testConnector(id, trial.action, args);
                setTrial({ ...trial, result: out.text.slice(0, 4000) });
              })
            }
          >
            AUSFÜHREN
          </button>
          {trial.result && <pre className="trial-result mono">{trial.result}</pre>}
        </div>
      )}

      <h4 className="mono">3 · FREIGEBEN</h4>
      <p className="resource__desc">
        {c.version ? `Freigegeben: Fassung ${c.version.version} von ${c.version.approved_by}, ${when(c.version.approved_at)} · ${c.version.hash.slice(0, 12)}` : 'Noch keine Fassung freigegeben.'} Nur die Administration
        gibt frei; jede Freigabe gilt genau für diese Fassung.
      </p>
      <div className="inline-form">
        <button className="btn btn--primary" disabled={chosen.length === 0 || c.status === 'withdrawn'} onClick={approve}>
          {chosen.length} AKTION(EN) FREIGEBEN
        </button>
        {c.status !== 'withdrawn' && (
          <button
            className="btn btn--ghost"
            onClick={() => {
              const reason = window.prompt('Warum zurückziehen? Laufende Agenten scheitern beim nächsten Aufruf mit diesem Grund.');
              if (reason !== null) void guard(() => api.withdrawConnector(id, reason));
            }}
          >
            ZURÜCKZIEHEN
          </button>
        )}
      </div>

      <h4 className="mono">VERBUNDENE KONTEN</h4>
      <ul className="plain-list">
        {c.accounts.length === 0 && <li className="table__empty">Niemand.</li>}
        {c.accounts.map((a) => (
          <li key={a.person}>
            {a.person} · seit {when(a.connected_at)}{' '}
            <button className="rowbtn rowbtn--danger mono" onClick={() => {
                if (window.confirm(`Das Konto von ${a.person} trennen? Die Person muss es danach selbst neu verbinden.`)) void guard(() => api.removeAccount(id, a.person));
              }}>
              ENTFERNEN
            </button>
          </li>
        ))}
      </ul>

      <h4 className="mono">VERLAUF</h4>
      <ul className="plain-list">
        {data.events
          .slice()
          .reverse()
          .map((e, i) => (
            <li key={i}>
              <span className="mono">{when(e.at)}</span> · {e.type} · {e.actor}
            </li>
          ))}
      </ul>
    </div>
  );
}
