import { useCallback, useEffect, useState } from 'react';
import { useCan } from '../access';
import { api, type Connection, type SignIn, type StackScreen } from '../api';
import { Head, makeGuard, when } from './common';
import { said, t, tx, verbatim } from '../i18n';

/**
 * The stack's one MCP address (server/stack.ts): "My AI apps" for
 * everyone — which AI apps I connected, and "Disconnect" — and for the admin
 * the two decisions nobody else makes: which modules are offered, and which
 * apps may connect at all.
 */
export function StackApps({ onAuthLost }: { onAuthLost: () => void }) {
  const [screen, setScreen] = useState<StackScreen | null>(null);
  const [mine, setMine] = useState<Connection[] | null>(null);
  const [everyone, setEveryone] = useState<Connection[] | null>(null);
  const [signIns, setSignIns] = useState<SignIn[] | null>(null);
  const [error, setError] = useState('');
  const [newApp, setNewApp] = useState({ client_id: '', name: '' });
  const canManage = useCan('manage');

  const reload = useCallback(async () => {
    const s = await api.stack();
    setScreen(s);
    // PS-05 being down must not take the rest of this page with it.
    const remembered = await api.signIns().catch(() => ({ available: false, sign_ins: [] as SignIn[] }));
    setSignIns(remembered.available ? remembered.sign_ins : null);
    if (s.available) {
      setMine((await api.connections()).connections);
      if (canManage) setEveryone((await api.connections(true)).connections);
    }
  }, [canManage]);
  const guard = makeGuard(onAuthLost, setError, reload);

  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canManage]);

  if (!screen) return null;

  const allow = (app: { client_id: string; name: string }) => {
    const what = t('{app} ({client_id}) may then connect. What the app reads goes to its provider. Allow it?', { app: app.name, client_id: app.client_id });
    if (window.confirm(what)) void guard(() => api.stackSettings({ apps: [...screen.apps.map(({ client_id, name }) => ({ client_id, name })), app] }));
  };
  const remove = (clientId: string) =>
    void guard(() => api.stackSettings({ apps: screen.apps.filter((a) => a.client_id !== clientId).map(({ client_id, name }) => ({ client_id, name })) }));
  const offer = (slug: string, on: boolean) => {
    const offered = screen.modules.filter((m) => (m.slug === slug ? on : m.offered)).map((m) => m.slug);
    void guard(() => api.stackSettings({ modules: offered }));
  };

  const table = (rows: Connection[], showPerson: boolean) => (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>{t('App')}</th>
            {showPerson && <th>{t('Person')}</th>}
            <th>{t('Connected since')}</th>
            <th>{t('Last used')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td className="table__empty" colSpan={showPerson ? 5 : 4}>
                {t('No connected apps.')}
              </td>
            </tr>
          )}
          {rows.map((c) => (
            <tr key={c.id}>
              <td>
                {c.client_name}
                <div className="note-cell mono">{new URL(c.client_id).host}</div>
              </td>
              {showPerson && <td>{c.email}</td>}
              <td className="mono">{when(c.created_at)}</td>
              <td className="mono">{when(c.last_used_at)}</td>
              <td className="table__rowactions">
                <button className="rowbtn rowbtn--danger mono" onClick={() => void guard(() => api.disconnect(c.id))}>
                  {t('DISCONNECT')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <section className="stack-apps">
      <Head eyebrow={t('ONE ADDRESS FOR EVERYTHING')} title={t('My AI apps')} />
      <p className="resource__desc">
        {t('Claude, ChatGPT and other AI apps reach every module the administration offers at one address — with your rights, reading only. You connect in the app itself, and sign in there with your company account.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {screen.available ? (
        <div className="notice mono">{screen.endpoint}</div>
      ) : (
        <div className="notice">
          {t('The address is not available yet:')}
          <ul>
            {screen.blockers.map((b) => (
              <li key={b}>{said(b)}</li>
            ))}
          </ul>
        </div>
      )}
      {mine && table(mine, false)}

      {signIns && (
        <>
          <h3 className="section-title mono">{t('SAVED SIGN-INS')}</h3>
          <p className="resource__desc">{t('Where you signed in for an agent and chose “remember”. What is kept are the website’s cookies, encrypted — never your password. After 30 days at the latest you sign in again.')}</p>
          {signIns.length === 0 ? (
            <p className="table__empty">{t('No saved sign-ins.')}</p>
          ) : (
            <ul className="plain-list">
              {signIns.map((s) => (
                <li key={s.id}>
                  {tx('{agent} at {host} · until {date}', {
                    agent: <strong>{s.agent_title ?? s.agent}</strong>,
                    host: <span className="mono">{s.host}</span>,
                    date: when(s.expires_at),
                  })}{' '}
                  <button className="rowbtn rowbtn--danger mono" onClick={() => window.confirm(t('Delete the sign-in at {host}? The agent then has to ask you again.', { host: s.host })) && void guard(() => api.forgetSignIn(s.id))}>
                    {t('DELETE')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {canManage && (
        <>
          <h3 className="section-title mono">{t('ALLOWED AI APPS')}</h3>
          <p className="resource__desc">{t('Only these apps may connect. An app is known by its client ID, an https address.')}</p>
          <ul className="plain-list">
            {screen.apps.length === 0 && <li className="table__empty">{t('No app is allowed yet — nobody can connect.')}</li>}
            {screen.apps.map((a) => (
              <li key={a.client_id}>
                <strong>{a.name}</strong> <span className="mono note-cell">{a.client_id}</span> · {t('allowed by {person}', { person: a.added_by })}{' '}
                <button className="rowbtn rowbtn--danger mono" onClick={() => remove(a.client_id)}>
                  {t('REMOVE')}
                </button>
              </li>
            ))}
          </ul>
          {screen.requests.length > 0 && (
            <>
              <h4 className="mono">{t('HAVE TRIED')}</h4>
              <ul className="plain-list">
                {screen.requests.map((r) => (
                  <li key={r.client_id}>
                    <strong>{r.client_name}</strong> <span className="mono note-cell">{r.client_id}</span> · {r.attempts}× · {t('last {person}, {date}', { person: r.last_person, date: when(r.last_at) })}{' '}
                    <button className="rowbtn mono" onClick={() => allow({ client_id: r.client_id, name: r.client_name })}>
                      {t('ALLOW')}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              allow(newApp);
              setNewApp({ client_id: '', name: '' });
            }}
          >
            <input aria-label={t('Name of the app')} className="field__input" placeholder={t('Name, e.g. Claude')} value={newApp.name} onChange={(e) => setNewApp({ ...newApp, name: e.target.value })} />
            <input aria-label={t('Client ID of the app')} className="field__input mono" placeholder={verbatim('https://…/client-id')} value={newApp.client_id} onChange={(e) => setNewApp({ ...newApp, client_id: e.target.value })} />
            <button className="btn" type="submit" disabled={!newApp.name.trim() || !newApp.client_id.startsWith('https://')}>
              {t('ALLOW APP')}
            </button>
          </form>

          <h3 className="section-title mono">{t('OFFERED MODULES')}</h3>
          <p className="resource__desc">{t('A connected app reaches what is ticked here — provided the module itself has switched its MCP server on and the person has rights there.')}</p>
          <div className="actions">
            {screen.modules.length === 0 && <span className="field__hint">{t('No modules are connected — that needs PS-01 and the modules’ addresses.')}</span>}
            {screen.modules.map((m) => (
              <label key={m.slug} className="actions__item">
                <input type="checkbox" checked={m.offered} onChange={(e) => offer(m.slug, e.target.checked)} />
                <span>{said(m.label)}</span>
              </label>
            ))}
          </div>

          {everyone && (
            <>
              <h3 className="section-title mono">{t('ALL CONNECTIONS')}</h3>
              {table(everyone, true)}
            </>
          )}
        </>
      )}
    </section>
  );
}
