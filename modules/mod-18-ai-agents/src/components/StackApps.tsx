import { useCallback, useEffect, useState } from 'react';
import { useCan } from '../access';
import { api, type Connection, type SignIn, type StackScreen } from '../api';
import { Head, makeGuard, when } from './common';

/**
 * The stack's one MCP address (server/stack.ts): "Meine KI-Apps" for
 * everyone — which AI apps I connected, and "Trennen" — and for the admin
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
    const what = `${app.name} (${app.client_id}) darf sich dann verbinden. Was die App liest, geht an ihren Anbieter. Erlauben?`;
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
            <th>App</th>
            {showPerson && <th>Person</th>}
            <th>Verbunden seit</th>
            <th>Zuletzt genutzt</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td className="table__empty" colSpan={showPerson ? 5 : 4}>
                Keine verbundenen Apps.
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
                  TRENNEN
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
      <Head eyebrow="EINE ADRESSE FÜR ALLES" title="Meine KI-Apps" />
      <p className="resource__desc">
        Claude, ChatGPT und andere KI-Apps erreichen über eine Adresse alle Module, die die Administration anbietet — mit deinen Rechten, nur lesend. Verbunden wird in der App selbst; angemeldet wirst du dabei mit deinem Firmenkonto.
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {screen.available ? (
        <div className="notice mono">{screen.endpoint}</div>
      ) : (
        <div className="notice">
          Die Adresse ist noch nicht verfügbar:
          <ul>
            {screen.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}
      {mine && table(mine, false)}

      {signIns && (
        <>
          <h3 className="section-title mono">GESPEICHERTE ANMELDUNGEN</h3>
          <p className="resource__desc">Wo du dich für einen Agenten angemeldet und „merken“ gewählt hast. Gespeichert sind die Cookies der Website, verschlüsselt — nie dein Passwort. Nach höchstens 30 Tagen meldest du dich wieder an.</p>
          {signIns.length === 0 ? (
            <p className="table__empty">Keine gespeicherten Anmeldungen.</p>
          ) : (
            <ul className="plain-list">
              {signIns.map((s) => (
                <li key={s.id}>
                  <strong>{s.agent_title ?? s.agent}</strong> bei <span className="mono">{s.host}</span> · bis {when(s.expires_at)}{' '}
                  <button className="rowbtn rowbtn--danger mono" onClick={() => window.confirm(`Anmeldung bei ${s.host} löschen? Der Agent muss dich dann wieder bitten.`) && void guard(() => api.forgetSignIn(s.id))}>
                    LÖSCHEN
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {canManage && (
        <>
          <h3 className="section-title mono">ERLAUBTE KI-APPS</h3>
          <p className="resource__desc">Nur diese Apps dürfen sich verbinden. Eine App erkennt man an ihrer Client-ID, einer https-Adresse.</p>
          <ul className="plain-list">
            {screen.apps.length === 0 && <li className="table__empty">Noch keine App erlaubt — niemand kann sich verbinden.</li>}
            {screen.apps.map((a) => (
              <li key={a.client_id}>
                <strong>{a.name}</strong> <span className="mono note-cell">{a.client_id}</span> · erlaubt von {a.added_by}{' '}
                <button className="rowbtn rowbtn--danger mono" onClick={() => remove(a.client_id)}>
                  ENTFERNEN
                </button>
              </li>
            ))}
          </ul>
          {screen.requests.length > 0 && (
            <>
              <h4 className="mono">HABEN ES VERSUCHT</h4>
              <ul className="plain-list">
                {screen.requests.map((r) => (
                  <li key={r.client_id}>
                    <strong>{r.client_name}</strong> <span className="mono note-cell">{r.client_id}</span> · {r.attempts}× · zuletzt {r.last_person}, {when(r.last_at)}{' '}
                    <button className="rowbtn mono" onClick={() => allow({ client_id: r.client_id, name: r.client_name })}>
                      ERLAUBEN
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
            <input aria-label="Name der App" className="field__input" placeholder="Name, z. B. Claude" value={newApp.name} onChange={(e) => setNewApp({ ...newApp, name: e.target.value })} />
            <input aria-label="Client-ID der App" className="field__input mono" placeholder="https://…/client-id" value={newApp.client_id} onChange={(e) => setNewApp({ ...newApp, client_id: e.target.value })} />
            <button className="btn" type="submit" disabled={!newApp.name.trim() || !newApp.client_id.startsWith('https://')}>
              APP ERLAUBEN
            </button>
          </form>

          <h3 className="section-title mono">ANGEBOTENE MODULE</h3>
          <p className="resource__desc">Was hier abgehakt ist, erreicht eine verbundene App — sofern das Modul selbst seinen MCP-Server eingeschaltet hat und die Person dort Rechte hat.</p>
          <div className="actions">
            {screen.modules.length === 0 && <span className="field__hint">Keine Module angebunden — dafür braucht es PS-01 und die Adressen der Module.</span>}
            {screen.modules.map((m) => (
              <label key={m.slug} className="actions__item">
                <input type="checkbox" checked={m.offered} onChange={(e) => offer(m.slug, e.target.checked)} />
                <span>{m.label}</span>
              </label>
            ))}
          </div>

          {everyone && (
            <>
              <h3 className="section-title mono">ALLE VERBINDUNGEN</h3>
              {table(everyone, true)}
            </>
          )}
        </>
      )}
    </section>
  );
}
