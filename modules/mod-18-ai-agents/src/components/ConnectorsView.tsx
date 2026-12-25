import { useCallback, useEffect, useState } from 'react';
import { useCan } from '../access';
import { api, type AgentModule, type ConnectorAction, type ConnectorFull, type ConnectorPublic, type ConnectorStatus } from '../api';
import { decimalText, parseDecimal } from '../numbers';
import { said, t, tn, verbatim } from '../i18n';
import { Head, makeGuard, when } from './common';

/**
 * Connectors outside the stack (server/connector-admin.ts, PS-05): everyone
 * sees what is approved, connects their own account and may request one;
 * only the admin (`manage`) sets a connector up, reads and tries its actions,
 * approves a version and withdraws it.
 */

const STATUS: Record<ConnectorStatus, string> = {
  requested: t('REQUESTED'),
  draft: t('BEING SET UP'),
  active: t('APPROVED{#connector}'),
  changed: t('CHANGE WAITS FOR REVIEW'),
  withdrawn: t('WITHDRAWN'),
};

/** In a connector's history (PS-05's words for what happened). */
const EVENT: Record<string, string> = {
  requested: t('Requested'),
  configured: t('Set up'),
  discovered: t('Offer read'),
  approved: t('Approved'),
  blocked: t('Blocked: the offer changed'),
  withdrawn: t('Withdrawn'),
  connected: t('Account connected'),
  disconnected: t('Account disconnected'),
  refresh_failed: t('Sign-in expired'),
};

const KINDS = [
  { value: 'm365_graph', label: verbatim('Microsoft 365 (Graph)') },
  { value: 'workiq', label: verbatim('Microsoft 365 (Work IQ)') },
  { value: 'web', label: t('Web (search and read)') },
  { value: 'browser', label: t('Browser (visible, the person signs in)') },
  { value: 'mcp', label: t('MCP server') },
] as const;

const kindLabel = (c: { kind: string; template: string | null }) =>
  c.template === 'workiq' ? verbatim('Microsoft 365 (Work IQ)') : c.kind === 'm365_graph' ? verbatim('Microsoft 365 (Graph)') : c.kind === 'web' ? t('Web') : c.kind === 'browser' ? t('Browser') : t('MCP server');
/** What the request is sent with: a name the record keeps, the same in every language. */
const defaultName = (kind: string) => (kind === 'mcp' ? '' : kind === 'web' ? verbatim('Web') : kind === 'browser' ? verbatim('Browser') : verbatim('Microsoft 365'));
const sites = (raw: string) => raw.split(/[\s,]+/).filter(Boolean);

function Badge({ status }: { status: ConnectorStatus }) {
  return <span className={`badge badge--connector-${status} mono`}>{STATUS[status]}</span>;
}

/** The outcome of a sign-in, from the address PS-05 sent the browser back to. */
function signInOutcome(): string | null {
  const q = new URLSearchParams(window.location.search);
  if (!q.has('connector')) return null;
  const message = q.get('connected') === '1' ? t('Account connected.') : t('Signing in failed: {error}', { error: said(q.get('error') ?? 'unknown') });
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.hash);
  return message;
}

export function ConnectorsView({ me, onAuthLost }: { me: string; onAuthLost: () => void }) {
  const [list, setList] = useState<{ available: boolean; manage?: boolean; connectors: (ConnectorFull | ConnectorPublic)[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<string | null>(signInOutcome);
  const [open, setOpen] = useState<number | null>(null);
  const [ask, setAsk] = useState({ kind: 'm365_graph' as (typeof KINDS)[number]['value'], name: defaultName('m365_graph'), reason: '' });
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
      <Head eyebrow={t('OUTSIDE THE STACK')} title={t('Connectors')} />
      <p className="resource__desc">
        {t('Microsoft 365 and other systems agents may read. The administration reviews each connector and approves it in a fixed version; if the provider changes something, it is blocked until the change has been reviewed. Agents always use it with your own account.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {notice && (
        <div className="notice">
          {notice}{' '}
          <button className="rowbtn mono" onClick={() => setNotice(null)}>
            {t('OK')}
          </button>
        </div>
      )}
      {!list.available && <div className="notice">{t('No connector gateway is connected — that needs PS-05 (INTEGRATION_URL).')}</div>}

      {list.available && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('Connector')}</th>
                <th>{t('Kind')}</th>
                <th>{t('Status')}</th>
                <th>{t('Actions')}</th>
                <th>{t('My account')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.connectors.length === 0 && (
                <tr>
                  <td className="table__empty" colSpan={6}>
                    {t('No connector yet.')}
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
                        <span className="field__hint">{mode === 'company' ? t('company access') : t('no sign-in')}</span>
                      ) : mineConnected ? (
                        <>
                          {t('connected')}{' '}
                          <button className="rowbtn rowbtn--danger mono" onClick={() => void guard(() => api.disconnectAccount(c.id))}>
                            {t('DISCONNECT')}
                          </button>
                        </>
                      ) : c.status === 'active' || (full && c.status === 'draft') ? (
                        <button className="rowbtn mono" onClick={() => connect(c.id)}>
                          {t('CONNECT')}
                        </button>
                      ) : (
                        <span className="field__hint">—</span>
                      )}
                    </td>
                    <td className="table__rowactions">
                      {list.manage && (
                        <button className="rowbtn mono" onClick={() => setOpen(open === c.id ? null : c.id)}>
                          {open === c.id ? t('CLOSE') : t('SET UP')}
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
          <h3 className="section-title mono">{t('REQUEST A CONNECTOR')}</h3>
          <p className="resource__desc">{t('Is a data source missing? The request goes to the administration — without credentials. They set the connector up and approve it.')}</p>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void guard(async () => {
                await api.requestConnector({ name: ask.name, kind: ask.kind === 'workiq' ? 'mcp' : ask.kind, template: ask.kind === 'workiq' ? 'workiq' : undefined, reason: ask.reason });
                setAsk({ ...ask, reason: '' });
                setNotice(t('Requested — the administration has been told.'));
              });
            }}
          >
            <select aria-label={t('Kind of connection')} className="field__input" value={ask.kind} onChange={(e) => setAsk({ ...ask, kind: e.target.value as typeof ask.kind, name: defaultName(e.target.value) })}>
              {KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
            <input aria-label={t('Name')} className="field__input" placeholder={t('Name, e.g. Business Central')} value={ask.name} onChange={(e) => setAsk({ ...ask, name: e.target.value })} />
            <input aria-label={t('What for?')} className="field__input" placeholder={t('What for?')} value={ask.reason} onChange={(e) => setAsk({ ...ask, reason: e.target.value })} />
            <button className="btn" type="submit" disabled={!ask.name.trim()}>
              {t('REQUEST')}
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
      ? t('Switch {module} off for agents? Running agents lose access at their next step.', { module: said(m.label) })
      : t('Switch {module} on for agents? Agents then read there with the rights of the person they run for.', { module: said(m.label) });
    if (window.confirm(question)) void guard(() => api.setAgentModule(m.slug, !m.enabled));
  };
  return (
    <>
      <Head eyebrow={t('IN THE STACK')} title={t('Modules for agents')} />
      <p className="resource__desc">
        {t('Which 0815 modules agents may read. Every module is off until the administration switches it on here on purpose; the module’s own AI access has to be on as well.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {manage && modules.every((m) => !m.enabled) && <div className="notice">{t('No module is switched on for agents yet — so far agents can use only connectors.')}</div>}
      <ul className="plain-list">
        {modules.map((m) => (
          <li key={m.slug}>
            <strong>{said(m.label)}</strong> · {m.enabled ? t('on ({person}, {date})', { person: m.enabled_by ?? '—', date: when(m.enabled_at) }) : t('off')}{' '}
            {manage && (
              <button className={`rowbtn mono${m.enabled ? ' rowbtn--danger' : ''}`} onClick={() => flip(m)}>
                {m.enabled ? t('SWITCH OFF') : t('SWITCH ON')}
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
  const block = (h: string) => window.confirm(t('Block signing in at {host}? Existing confirmations are dropped, and nobody can confirm the website themselves again.', { host: h })) && void guard(() => api.blockLoginSite(h));
  return (
    <>
      <h3 className="section-title mono">{t('SIGN-IN WEBSITES PEOPLE CONFIRMED THEMSELVES')}</h3>
      <p className="resource__desc">{t('Websites outside the sign-in list where somebody signed in for their agent. Reading stays as the rule says; only signing in is blocked.')}</p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <ul className="plain-list">
        {data.confirmed.length === 0 && <li className="table__empty">{t('None.')}</li>}
        {data.confirmed.map((c) => (
          <li key={`${c.person}|${c.host}`}>
            <span className="mono">{c.host}</span> · {c.person} · {when(c.confirmed_at)}{' '}
            <button className="rowbtn rowbtn--danger mono" onClick={() => block(c.host)}>
              {t('BLOCK')}
            </button>
          </li>
        ))}
      </ul>
      <h4 className="mono">{t('BLOCKED')}</h4>
      <ul className="plain-list">
        {data.blocked.length === 0 && <li className="table__empty">{t('None.')}</li>}
        {data.blocked.map((b) => (
          <li key={b.host}>
            <span className="mono">{b.host}</span> · {t('by {person}, {date}', { person: b.blocked_by, date: when(b.blocked_at) })}{' '}
            <button className="rowbtn mono" onClick={() => void guard(() => api.unblockLoginSite(b.host))}>
              {t('UNBLOCK')}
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
        <input aria-label={t('Website')} className="field__input mono" placeholder={verbatim('website.example')} value={host} onChange={(e) => setHost(e.target.value)} />
        <button className="btn" type="submit" disabled={!host.includes('.')}>
          {t('BLOCK')}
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
    const lines = chosen.map(([name, p]) => (p.access === 'read' ? t('• {name} — reads', { name }) : t('• {name} — writes (usable only through proposals)', { name }))).join('\n');
    // The rule is part of the version: the confirmation says which one is approved.
    const allowed = sites(form.allowed_sites).length;
    const blocked = sites(form.blocked_sites).length;
    const logins = sites(form.login_sites).join(', ');
    const previews = sites(form.preview_sites ?? '').join(', ');
    const rule = web
      ? [
          '',
          form.site_rule === 'list' ? t('Websites: only the list ({n}).', { n: allowed }) : blocked ? t('Websites: all public ones, except {n} blocked.', { n: blocked }) : t('Websites: all public ones.'),
          form.with_company_data === 'yes' ? t('Runs with company data: only the list, without searching.') : t('Runs with company data: no web.'),
          ...(browser
            ? [
                form.self_confirm_logins === 'yes'
                  ? logins
                    ? t('Signing in (only by the person themselves): {sites} — others the person confirms.', { sites: logins })
                    : t('Signing in (only by the person themselves): only where the person confirms the website.')
                  : logins
                    ? t('Signing in (only by the person themselves): {sites}.', { sites: logins })
                    : t('Signing in (only by the person themselves): nowhere.'),
                ...(previews ? [t('Preview addresses (inside the company network too): {sites}.', { sites: previews })] : []),
              ]
            : []),
        ]
      : [];
    const question = [t('Approve this version? Agents may then:'), lines, ...rule, '', t('The model reads only the descriptions shown here.')].join('\n');
    if (!window.confirm(question)) return;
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
          {t('Requested by {person}: “{reason}”', { person: c.requested_by, reason: c.reason })}
        </p>
      )}
      {c.status === 'changed' && <div className="notice">{t('The provider changed something, or the set-up was changed. Read the offer again, review the difference and approve a new version.')}</div>}

      <h4 className="mono">{t('1 · SET-UP')}</h4>
      <div className="setup-grid">
        {generic && field('url', t('Address of the MCP server'), text('url', verbatim('https://…/mcp')))}
        {generic &&
          field(
            'auth_mode',
            t('Sign-in'),
            <select className="field__input" value={form.auth_mode} onChange={(e) => setForm({ ...form, auth_mode: e.target.value })}>
              <option value="person">{t('per person (OAuth)')}</option>
              <option value="company">{t('company access (token)')}</option>
              <option value="none">{t('none')}</option>
            </select>,
          )}
        {microsoft && field('tenant', t('Entra tenant'), text('tenant', verbatim('company.onmicrosoft.com')))}
        {web &&
          field(
            'site_rule',
            t('Which websites'),
            <select className="field__input" value={form.site_rule} onChange={(e) => setForm({ ...form, site_rule: e.target.value })}>
              <option value="public">{t('all public ones (with a block list) — for research')}</option>
              <option value="list">{t('only the list')}</option>
            </select>,
            t('One rule, not every website on its own. Private addresses are always blocked.'),
          )}
        {web && field('allowed_sites', t('List of allowed websites'), textarea('allowed_sites', verbatim('portal.example\nfunding.example')), t('One per line; subdomains are included (www.portal.example).'))}
        {web && form.site_rule === 'public' && field('blocked_sites', t('Block list'), textarea('blocked_sites', verbatim('casino.example')))}
        {web &&
          field(
            'with_company_data',
            t('Runs that also read company data'),
            <select className="field__input" value={form.with_company_data} onChange={(e) => setForm({ ...form, with_company_data: e.target.value })}>
              <option value="no">{t('read no web')}</option>
              <option value="yes">{t('read only the list, without searching')}</option>
            </select>,
            t('Otherwise a web page could get the agent to put company data into an address or a search.'),
          )}
        {browser &&
          field(
            'login_sites',
            t('Sign-in websites'),
            textarea('login_sites', verbatim('portal.example\ntax.example')),
            t('Exactly these addresses, one per line. Only here may the person take over the browser and sign in — never the agent itself. Otherwise a fake page could steal a password.'),
          )}
        {browser &&
          field(
            'preview_sites',
            t('Preview addresses'),
            textarea('preview_sites', verbatim('http://preview.company.internal:3000')),
            t('For check agents: exactly these addresses (with the port), one per line — inside the company network too. Reachable only if they are also entered at the browser service (BROWSER_PREVIEW_ORIGINS); otherwise the company network stays blocked.'),
          )}
        {browser &&
          field(
            'self_confirm_logins',
            t('Other sign-in websites'),
            <select className="field__input" value={form.self_confirm_logins} onChange={(e) => setForm({ ...form, self_confirm_logins: e.target.value })}>
              <option value="no">{t('not allowed')}</option>
              <option value="yes">{t('the person confirms them (with the real address in view)')}</option>
            </select>,
          )}
        {search &&
          field(
            'search_provider',
            t('Web search'),
            <select className="field__input" value={form.search_provider} onChange={(e) => setForm({ ...form, search_provider: e.target.value })}>
              <option value="">{t('none — only read pages')}</option>
              <option value="brave">{verbatim('Brave Search API')}</option>
            </select>,
          )}
        {search && form.search_provider && field('secret', t('API key'), text('secret', c.has_secret ? t('•••••• (saved — leave empty)') : '', 'password'))}
        {search && form.search_provider && field('search_price_cents', t('Price per search (cents)'), text('search_price_cents', verbatim('0,5')), t('Counts towards the cost of the run.'))}
        {(microsoft || form.auth_mode === 'person') && field('client_id', t('App ID (client ID)'), text('client_id'), microsoft ? t('The company’s app registration in Entra.') : t('Empty: the server takes the client address of PS-05.'))}
        {!web && (microsoft || form.auth_mode !== 'none') &&
          field('secret', form.auth_mode === 'company' ? t('Token') : t('App secret'), text('secret', c.has_secret ? t('•••••• (saved — leave empty)') : '', 'password'))}
        {form.auth_mode === 'company' && field('allowed_people', t('Who may use the company access'), text('allowed_people', verbatim('anna@company.example, ben@company.example')), t('Checked at every call.'))}
        {field('daily_limit', t('Calls per day'), text('daily_limit', '', 'number'), t('Today: {n}', { n: c.calls_today }))}
      </div>
      <button className="btn" onClick={save}>
        {t('SAVE')}
      </button>

      <h4 className="mono">{t('2 · READ THE OFFER AND TRY IT')}</h4>
      <p className="resource__desc">
        {c.settings.auth_mode === 'person' && c.accounts.length === 0 ? `${t('Connect your own account first — the offer is read with your access.')} ` : ''}
        {c.discovered_at ? t('Read on {date}.', { date: when(c.discovered_at) }) : t('Not read yet.')}
      </p>
      <div className="inline-form">
        {c.settings.auth_mode === 'person' && (
          <button className="btn btn--ghost" onClick={() => connect(id)}>
            {t('CONNECT MY ACCOUNT')}
          </button>
        )}
        <button className="btn" onClick={() => void guard(() => api.discoverConnector(id))}>
          {t('READ THE OFFER')}
        </button>
      </div>

      {c.discovered && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th />
                <th>{t('Action')}</th>
                <th>{t('Classification')}</th>
                <th>{t('Text for the model')}</th>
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
                      <input aria-label={t('Allow {action}', { action: a.name })} type="checkbox" disabled={a.missing} checked={p.on} onChange={(e) => set({ on: e.target.checked })} />
                    </td>
                    <td>
                      <strong>
                        {c.prefix}.{a.name}
                      </strong>
                      <div className="note-cell">{a.title}</div>
                      {a.missing && <div className="field__error" role="alert">{t('The server does not offer {tool}.', { tool: a.remote_tool })}</div>}
                    </td>
                    <td>
                      <select aria-label={t('{action}: access', { action: a.name })} className="field__input" value={p.access} onChange={(e) => set({ access: e.target.value as 'read' | 'write' })}>
                        <option value="read">{t('reads')}</option>
                        <option value="write">{t('writes')}</option>
                      </select>
                      {a.access === 'write' && p.access === 'read' && (
                        <label className="actions__item">
                          <input type="checkbox" checked={p.reviewed} onChange={(e) => set({ reviewed: e.target.checked })} />
                          <span>{t('Reviewed: only reads')}</span>
                        </label>
                      )}
                    </td>
                    <td>
                      <textarea aria-label={t('{action}: description', { action: a.name })} className="field__input" rows={3} value={p.description} onChange={(e) => set({ description: e.target.value })} />
                    </td>
                    <td className="table__rowactions">
                      {a.access === 'read' && !a.missing && (
                        <button className="rowbtn mono" onClick={() => setTrial({ action: a.name, args: '{}', result: '' })}>
                          {t('TEST')}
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
          <strong className="mono">{t('TEST: {action}', { action: trial.action })}</strong>
          <textarea aria-label={t('Input for the test (JSON)')} className="field__input mono" rows={3} value={trial.args} onChange={(e) => setTrial({ ...trial, args: e.target.value })} />
          <button
            className="btn"
            onClick={() => {
              // Read before the guard: thrown inside it, the reason became "Something went wrong".
              let args: Record<string, unknown>;
              try {
                args = JSON.parse(trial.args) as Record<string, unknown>;
              } catch {
                setError(t('The input is not valid JSON.'));
                return;
              }
              void guard(async () => {
                const out = await api.testConnector(id, trial.action, args);
                setTrial({ ...trial, result: out.text.slice(0, 4000) });
              });
            }}
          >
            {t('RUN')}
          </button>
          {trial.result && <pre className="trial-result mono">{trial.result}</pre>}
        </div>
      )}

      <h4 className="mono">{t('3 · APPROVE')}</h4>
      <p className="resource__desc">
        {c.version
          ? t('Approved: version {version} by {person}, {date} · {hash}.', { version: c.version.version, person: c.version.approved_by, date: when(c.version.approved_at), hash: c.version.hash.slice(0, 12) })
          : t('No version approved yet.')}{' '}
        {t('Only the administration approves; each approval holds for exactly this version.')}
      </p>
      <div className="inline-form">
        <button className="btn btn--primary" disabled={chosen.length === 0 || c.status === 'withdrawn'} onClick={approve}>
          {tn(chosen.length, 'APPROVE {n} ACTION', 'APPROVE {n} ACTIONS')}
        </button>
        {c.status !== 'withdrawn' && (
          <button
            className="btn btn--ghost"
            onClick={() => {
              const reason = window.prompt(t('Why withdraw it? Running agents fail at their next call with this reason.'));
              if (reason !== null) void guard(() => api.withdrawConnector(id, reason));
            }}
          >
            {t('WITHDRAW')}
          </button>
        )}
      </div>

      <h4 className="mono">{t('CONNECTED ACCOUNTS')}</h4>
      <ul className="plain-list">
        {c.accounts.length === 0 && <li className="table__empty">{t('Nobody.')}</li>}
        {c.accounts.map((a) => (
          <li key={a.person}>
            {t('{person} · since {date}', { person: a.person, date: when(a.connected_at) })}{' '}
            <button className="rowbtn rowbtn--danger mono" onClick={() => {
                if (window.confirm(t('Disconnect the account of {person}? They then have to connect it again themselves.', { person: a.person }))) void guard(() => api.removeAccount(id, a.person));
              }}>
              {t('REMOVE')}
            </button>
          </li>
        ))}
      </ul>

      <h4 className="mono">{t('HISTORY')}</h4>
      <ul className="plain-list">
        {data.events
          .slice()
          .reverse()
          .map((e, i) => (
            <li key={i}>
              <span className="mono">{when(e.at)}</span> · {EVENT[e.type] ?? e.type} · {e.actor}
            </li>
          ))}
      </ul>
    </div>
  );
}
