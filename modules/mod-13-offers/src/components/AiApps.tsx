import { useCallback, useEffect, useState } from 'react';
import { Can, useAccess, useCan } from '../access';
import { said, t, tx, verbatim } from '../i18n';

/**
 * The AI-apps screen (copy-in; server/mcp.ts, docs/MCP-CONTRACT.md).
 *
 * Everyone sees which tools the module offers and keeps their own personal
 * keys. Only the admin (`manage`) switches the MCP server on, allows personal
 * keys, switches write tools on, and sees everyone's keys and calls — the
 * server refuses the rest whatever this screen shows.
 */

/** The levels of docs/ACCESS-LEVELS.md. */
const LEVELS = { view: t('view{#level}'), edit: t('edit{#level}'), manage: t('manage{#level}') };

interface Tool {
  name: string;
  title: string;
  description: string;
  route: string;
  level: 'view' | 'edit' | 'manage';
  write: boolean;
  enabled: boolean;
  mine: boolean;
}

interface Overview {
  allowed: boolean;
  endpoint: string;
  settings: { enabled: boolean; keys_allowed: boolean; write_tools: string[]; calls_per_minute: number; updated_at: string | null; updated_by: string | null };
  tools: Tool[];
}

interface Key {
  id: string;
  actor: string;
  label: string;
  scope: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  status: 'active' | 'expired' | 'revoked';
}

interface Call {
  at: string;
  actor: string;
  client: string | null;
  tool: string;
  ok: boolean;
  status: number;
  ms: number;
}

class Lost extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });
  if (res.status === 401) throw new Lost();
  const body = (await res.json().catch(() => ({}))) as { error?: string; details?: { message: string }[] };
  if (!res.ok) throw new Error([body.error === undefined ? t('Request failed ({status})', { status: res.status }) : said(body.error), ...(body.details ?? []).map((d) => said(d.message))].join(' — '));
  return body as T;
}

const day = (iso: string | null): string => (iso ? new Date(iso).toLocaleDateString() : '—');
const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : '—');

export function AiApps({ onAuthLost }: { onAuthLost: () => void }) {
  const access = useAccess();
  const manages = useCan('manage');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [keys, setKeys] = useState<Key[]>([]);
  const [allKeys, setAllKeys] = useState<Key[]>([]);
  const [calls, setCalls] = useState<Call[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [scope, setScope] = useState<'view' | 'edit'>('view');
  const [days, setDays] = useState(90);

  const guard = useCallback(
    async (work: () => Promise<void>) => {
      setError(null);
      try {
        await work();
      } catch (err) {
        if (err instanceof Lost) onAuthLost();
        else setError((err as Error).message);
      }
    },
    [onAuthLost],
  );

  const load = useCallback(
    () =>
      guard(async () => {
        setOverview(await call<Overview>('/api/mcp'));
        setKeys((await call<{ keys: Key[] }>('/api/mcp/keys')).keys);
        if (manages) {
          setAllKeys((await call<{ keys: Key[] }>('/api/mcp/keys/all')).keys);
          setCalls((await call<{ calls: Call[] }>('/api/mcp/calls')).calls);
        }
      }),
    [guard, manages],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const save = (change: Partial<Overview['settings']>) =>
    guard(async () => {
      await call('/api/mcp/settings', { method: 'PUT', body: JSON.stringify(change) });
      await load();
    });

  const switchOn = () => {
    const ok = window.confirm(
      t('Switch the MCP server on?') +
        '\n\n' +
        t('AI assistants your people connect (Claude, ChatGPT, Copilot) can then read this module with each person’s own rights. What a tool returns goes to that assistant’s model provider. Every change is logged.'),
    );
    if (ok) void save({ enabled: true });
  };

  const createKey = () =>
    guard(async () => {
      const res = await call<{ secret: string }>('/api/mcp/keys', { method: 'POST', body: JSON.stringify({ label, scope, expires_in_days: days }) });
      setSecret(res.secret);
      setLabel('');
      await load();
    });

  const revoke = (id: string) =>
    guard(async () => {
      await call(`/api/mcp/keys/${id}/revoke`, { method: 'POST' });
      await load();
    });

  if (!overview) return <div className="boot mono">{error ?? t('LOADING…')}</div>;
  const { settings } = overview;
  const address = `${window.location.origin}${overview.endpoint}`;
  const canCreate = overview.allowed && settings.enabled && settings.keys_allowed;

  return (
    <section className="resource">
      <header className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('MCP')}</p>
          <h1 className="resource__title">{t('AI apps')}</h1>
          <p className="resource__desc">
            {t('Connect an AI assistant — Claude, ChatGPT, Microsoft Copilot — to this module. It works with your own rights here and only reads, unless the admin switches a drafting tool on.')}
          </p>
        </div>
      </header>
      {error && <p className="resource__error" role="alert">{error}</p>}

      <h2 className="section-title mono">{t('Status')}</h2>
      <p>
        {!overview.allowed
          ? t('The operator has switched MCP off for this installation (MCP_ALLOWED=false).')
          : settings.enabled
            ? t('On. Address: {address}', { address })
            : t('Off — the admin can switch it on.')}
        {settings.updated_by && ` ${t('Last changed by {person}, {time}.', { person: settings.updated_by, time: when(settings.updated_at) })}`}
      </p>

      <Can level="manage">
        <div className="toolbar">
          {settings.enabled ? (
            <button className="btn btn--ghost" onClick={() => void save({ enabled: false })}>
              {t('Switch MCP off')}
            </button>
          ) : (
            <button className="btn btn--primary" disabled={!overview.allowed} onClick={switchOn}>
              {t('Switch MCP on…')}
            </button>
          )}
          <label className="toolbar__toggle">
            <input type="checkbox" checked={settings.keys_allowed} onChange={(e) => void save({ keys_allowed: e.target.checked })} /> {t('Allow personal keys')}
          </label>
          <label className="field">
            <span className="field__label">{t('Calls per person and minute')}</span>
            <input
              className="field__input"
              type="number"
              min={1}
              max={600}
              defaultValue={settings.calls_per_minute}
              onBlur={(e) => Number(e.target.value) !== settings.calls_per_minute && void save({ calls_per_minute: Number(e.target.value) })}
            />
          </label>
        </div>
      </Can>

      <h2 className="section-title mono">{t('Tools')}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Tool')}</th>
              <th>{t('What it does')}</th>
              <th>{t('Level')}</th>
              <th>{t('Kind')}</th>
            </tr>
          </thead>
          <tbody>
            {overview.tools.map((tool) => (
              <tr key={tool.name}>
                <td>
                  <span className="mono">{tool.name}</span>
                  <br />
                  {said(tool.title)}
                </td>
                <td>{tool.description}</td>
                <td className="mono">{LEVELS[tool.level]}</td>
                <td>
                  {!tool.write ? (
                    t('read')
                  ) : manages ? (
                    <label>
                      <input
                        type="checkbox"
                        checked={tool.enabled}
                        onChange={(e) =>
                          void save({
                            write_tools: e.target.checked ? [...settings.write_tools, tool.name] : settings.write_tools.filter((name) => name !== tool.name),
                          })
                        }
                      />{' '}
                      {t('draft{#verb}')}
                    </label>
                  ) : (
                    tool.enabled ? t('draft{#verb}') : t('draft (off){#verb}')
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className="section-title mono">{t('My keys')}</h2>
      {secret && (
        <div className="login__codes">
          <p>{t('Your new key — copy it now, it is not shown again:')}</p>
          <p className="mono login__secret">{secret}</p>
          <p>
            {tx('In the assistant, add a custom connector with the address {address} and this key as API key (Bearer token).', {
              address: <span className="mono">{address}</span>,
            })}
          </p>
          <button className="btn btn--ghost" onClick={() => setSecret(null)}>
            {t('Done')}
          </button>
        </div>
      )}
      {canCreate ? (
        <div className="toolbar">
          <label className="field">
            <span className="field__label">{t('For which app')}</span>
            <input className="field__input" value={label} maxLength={80} placeholder={t('e.g. Claude')} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">{t('May')}</span>
            <select className="field__input" value={scope} onChange={(e) => setScope(e.target.value as 'view' | 'edit')}>
              <option value="view">{t('read')}</option>
              {access !== 'view' && <option value="edit">{t('read and draft')}</option>}
            </select>
          </label>
          <label className="field">
            <span className="field__label">{t('Valid for days')}</span>
            <input className="field__input" type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} />
          </label>
          <button className="btn btn--primary" disabled={label.trim() === ''} onClick={() => void createKey()}>
            {t('Create key')}
          </button>
        </div>
      ) : (
        <p>{t('Personal keys are not switched on here.')}</p>
      )}
      <KeyTable keys={keys} onRevoke={revoke} showOwner={false} />

      <Can level="manage">
        <h2 className="section-title mono">{t('Everyone’s keys')}</h2>
        <KeyTable keys={allKeys} onRevoke={revoke} showOwner />
        <h2 className="section-title mono">{t('Recent calls')}</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('When')}</th>
                <th>{t('Who')}</th>
                <th>{t('Tool')}</th>
                <th>{t('App')}</th>
                <th>{t('Result')}</th>
              </tr>
            </thead>
            <tbody>
              {calls.length === 0 && (
                <tr>
                  <td className="table__empty" colSpan={5}>
                    {t('No calls yet.')}
                  </td>
                </tr>
              )}
              {calls.map((c, i) => (
                <tr key={i}>
                  <td className="mono">{when(c.at)}</td>
                  <td>{c.actor}</td>
                  <td className="mono">{c.tool}</td>
                  <td>{c.client ?? '—'}</td>
                  <td className="mono">
                    {c.ok ? t('ok') : t('failed ({status})', { status: c.status })} · {verbatim(`${c.ms} ms`)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Can>
    </section>
  );
}

function KeyTable({ keys, onRevoke, showOwner }: { keys: Key[]; onRevoke: (id: string) => void; showOwner: boolean }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {showOwner && <th>{t('Person')}</th>}
            <th>{t('App')}</th>
            <th>{t('May')}</th>
            <th>{t('Created')}</th>
            <th>{t('Expires')}</th>
            <th>{t('Last used')}</th>
            <th>{t('Status')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.length === 0 && (
            <tr>
              <td className="table__empty" colSpan={showOwner ? 8 : 7}>
                {t('No keys.')}
              </td>
            </tr>
          )}
          {keys.map((k) => (
            <tr key={k.id}>
              {showOwner && <td>{k.actor}</td>}
              <td>{k.label}</td>
              <td className="mono">{k.scope === 'edit' ? t('read, draft') : t('read')}</td>
              <td className="mono">{day(k.created_at)}</td>
              <td className="mono">{day(k.expires_at)}</td>
              <td className="mono">{when(k.last_used_at)}</td>
              <td className="mono">{k.status}</td>
              <td className="table__rowactions">
                {k.status === 'active' && (
                  <button className="rowbtn rowbtn--danger" onClick={() => onRevoke(k.id)}>
                    {t('Revoke')}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
