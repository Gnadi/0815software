import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Screen, type ScreenState, type ScreenSummary } from '../api';
import { Head, makeGuard, when } from './common';

const STATE: Record<ScreenState, string> = {
  working: 'Agent arbeitet',
  needs_person: 'Wartet auf Sie',
  confirm: 'Wartet auf Ihr Ja',
  taken_over: 'Sie bedienen',
  paused: 'Angehalten',
  closed: 'Beendet',
};
// The run badges' colours: waiting for me, under way, done.
const TONE: Record<ScreenState, string> = { working: 'run-running', needs_person: 'run-queued', confirm: 'run-queued', taken_over: 'run-running', paused: 'run-cancelled', closed: 'run-succeeded' };

function Badge({ state }: { state: ScreenState }) {
  return <span className={`badge badge--${TONE[state]} mono`}>{STATE[state]}</span>;
}

const EVENT: Record<string, string> = {
  opened: 'Browser geöffnet',
  visited: 'Seite geöffnet',
  refused: 'Von der Regel abgelehnt',
  action: 'Aktion',
  needs_person: 'Wartet auf Sie',
  confirm_asked: 'Fragt nach Ihrem Ja',
  confirmed: 'Ja gesagt',
  not_sent: 'Nicht gesendet, die Seite hatte sich geändert',
  signed_in: 'Anmeldung',
  declined: 'Nein gesagt',
  taken_over: 'Übernommen',
  given_back: 'Zurückgegeben',
  login_site_confirmed: 'Anmelde-Website selbst bestätigt',
  paused: 'Angehalten',
  resumed: 'Fortgesetzt',
  closed: 'Beendet',
};

const REASON: Record<string, string> = {
  login: 'sich anzumelden',
  second_factor: 'den zweiten Faktor einzugeben',
  captcha: 'ein Captcha zu lösen',
  stuck: 'weiterzuhelfen',
};

/** My agents' browsers, newest first — the ones waiting for me on top of mind. */
export function ScreensView({ open, onAuthLost }: { open: (id: number) => void; onAuthLost: () => void }) {
  const [data, setData] = useState<{ available: boolean; screens: ScreenSummary[] } | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(async () => setData(await api.screens()), []);
  const guard = makeGuard(onAuthLost, setError, reload);
  useEffect(() => {
    void guard(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section>
      <Head eyebrow="BROWSER" title="Browser meiner Agenten" />
      <p className="field__hint">
        Wo ein Agent im Browser arbeitet, sehen nur Sie zu. Anmelden, Codes und Captchas erledigen Sie selbst; senden, herunterladen und bezahlen tut er erst nach Ihrem Ja.
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {data && !data.available && <div className="notice">Kein Browser-Dienst eingerichtet (BROWSER_URL fehlt).</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>Lauf</th>
              <th>Status</th>
              <th>Geöffnet</th>
            </tr>
          </thead>
          <tbody>
            {data?.screens.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={4}>
                  Noch kein Browser.
                </td>
              </tr>
            )}
            {data?.screens.map((s) => (
              <tr key={s.id} onClick={() => open(s.id)} className="is-clickable">
                <td className="table__id mono"><button type="button" className="linklike">#{s.id}</button></td>
                <td className="mono">{s.run_id ? `#${s.run_id}` : '—'}</td>
                <td>
                  <Badge state={s.state} />
                </td>
                <td className="mono">{when(s.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Keys passed on as keys; everything printable goes as text. */
const SPECIAL = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/**
 * One browser, live: the picture, what it waits for, and the person's controls.
 * While taken over, clicks, wheel and keys on the picture go to the browser —
 * and nowhere else: this module forwards them and records none.
 */
export function ScreenDetailView({ id, back, openRun, onAuthLost }: { id: number; back: () => void; openRun: (id: number) => void; onAuthLost: () => void }) {
  const [screen, setScreen] = useState<Screen | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [siteChecked, setSiteChecked] = useState(false);
  const [remember, setRemember] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const reload = useCallback(async () => setScreen((await api.screen(id)).screen), [id]);
  const guard = makeGuard(onAuthLost, setError, reload);

  // State every 2 s, picture every second, while it is open.
  useEffect(() => {
    let live = true;
    void guard(async () => undefined);
    const state = setInterval(() => void reload().catch(() => undefined), 2000);
    const picture = setInterval(() => {
      if (!live) return;
      void api
        .screenFrame(id)
        .then((f) => f.frame && setFrame(`data:${f.type};base64,${f.frame}`))
        .catch(() => undefined);
    }, 1000);
    return () => {
      live = false;
      clearInterval(state);
      clearInterval(picture);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const mine = screen?.state === 'taken_over';
  const closed = screen?.state === 'closed';

  // Picture pixels to browser pixels: the image may be shown smaller than it is.
  const point = (e: { clientX: number; clientY: number }) => {
    const el = img.current!;
    const box = el.getBoundingClientRect();
    return { x: Math.round(((e.clientX - box.left) / box.width) * el.naturalWidth), y: Math.round(((e.clientY - box.top) / box.height) * el.naturalHeight) };
  };
  // One after another: sent side by side, fast typing would reach the page
  // out of order — a password with two letters swapped.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const send = (event: Parameters<typeof api.screenInput>[1]) => {
    queue.current = queue.current.then(() => api.screenInput(id, event)).catch((err) => setError((err as Error).message));
  };

  const w = screen?.waiting;
  return (
    <section>
      <button className="backlink mono" onClick={back}>
        ← BROWSER
      </button>
      <Head eyebrow={`BROWSER #${id}`} title={screen?.host ?? '…'}>
        {screen?.run_id && (
          <button className="btn btn--ghost" onClick={() => openRun(screen.run_id!)}>
            Lauf #{screen.run_id}
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {screen && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">STATUS</div>
              <div className="stat__value">
                <Badge state={screen.state} />
              </div>
            </div>
            <div className="stat">
              <div className="stat__label mono">ADRESSE</div>
              <div className="stat__value mono">{screen.url ?? '—'}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">SCHLIESST SPÄTESTENS</div>
              <div className="stat__value mono">{when(screen.closes_at)}</div>
            </div>
          </div>

          {w?.reason === 'confirm' && (
            <div className="notice">
              <p>
                Der Agent möchte: <strong>{w.what}</strong>
              </p>
              {w.sending?.to && (
                <p>
                  Geht an: <span className="mono screen__address">{w.sending.to}</span>
                </p>
              )}
              {w.sending && w.sending.fields.length > 0 && (
                <dl className="screen__sending">
                  {w.sending.fields.map((f, i) => (
                    <div key={i}>
                      <dt>{f.name}</dt>
                      <dd>{f.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <div className="form__actions">
                <button className="btn btn--primary" onClick={() => void guard(() => api.confirmScreen(id, true))}>
                  Ja, ausführen
                </button>
                <button className="btn btn--ghost" onClick={() => void guard(() => api.confirmScreen(id, false))}>
                  Nein
                </button>
              </div>
            </div>
          )}
          {w && w.reason !== 'confirm' && !mine && (
            <div className="notice">
              <p>
                Der Agent wartet darauf, dass Sie übernehmen, um {REASON[w.reason]}
                {w.host ? (
                  <>
                    {' '}
                    bei <strong className="mono">{w.host}</strong>
                  </>
                ) : null}
                .{w.what ? ` ${w.what}` : ''}
              </p>
              {w.login_allowed === false && (
                <label className="field">
                  <span className="field__hint">
                    {w.host} steht nicht auf der Liste der Anmelde-Websites. Prüfen Sie die Adresse oben genau — eine nachgemachte Seite kann Ihr Passwort abgreifen. Ob Sie sie selbst bestätigen dürfen, hat der Admin festgelegt.
                  </span>
                  <span>
                    <input type="checkbox" checked={siteChecked} onChange={(e) => setSiteChecked(e.target.checked)} /> Die Adresse ist die echte.
                  </span>
                </label>
              )}
              <button className="btn btn--primary" onClick={() => void guard(() => api.takeOver(id, siteChecked))}>
                Übernehmen
              </button>
            </div>
          )}

          <div className={`screen${mine ? ' screen--mine' : ''}`} tabIndex={mine ? 0 : -1} onKeyDown={(e) => {
            if (!mine) return;
            if (SPECIAL.has(e.key)) send({ type: 'key', key: e.key });
            else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) send({ type: 'text', text: e.key });
            else return;
            e.preventDefault();
          }} onPaste={(e) => {
            // From a password manager, say: it cannot fill a browser that is not the person's own.
            if (!mine) return;
            const text = e.clipboardData.getData('text/plain');
            for (let i = 0; i < text.length; i += 500) send({ type: 'text', text: text.slice(i, i + 500) });
            e.preventDefault();
          }}>
            {frame ? (
              <img
                ref={img}
                src={frame}
                alt="Der Browser des Agenten"
                className="screen__picture"
                onClick={(e) => mine && send({ type: 'click', ...point(e) })}
                onWheel={(e) => mine && send({ type: 'scroll', ...point(e), dy: Math.round(e.deltaY) })}
              />
            ) : (
              <div className="field__hint">{closed ? 'Der Browser ist geschlossen.' : 'Bild wird geladen…'}</div>
            )}
          </div>
          {mine &&
            screen.sign_in_pages
              ?.filter((p) => !p.allowed)
              .map((p) => (
                <div className="notice" key={p.host}>
                  <p>
                    <strong className="mono">{p.host}</strong> verlangt eine Anmeldung und steht nicht auf der Liste der Anmelde-Websites. Tippen ist hier gesperrt: Eine nachgemachte Seite kann Ihr Passwort abgreifen. Prüfen Sie die Adresse oben genau. Ob Sie sie
                    selbst bestätigen dürfen, hat der Admin festgelegt.
                  </p>
                  <button className="btn btn--ghost" onClick={() => void guard(() => api.takeOver(id, true))}>
                    Die Adresse ist die echte
                  </button>
                </div>
              ))}
          {mine && <p className="field__hint">Sie bedienen den Browser: Klicken und Tippen gehen direkt an die Seite. Der Agent sieht nichts, bis Sie zurückgeben.</p>}

          {!closed && (
            <div className="form__actions">
              {mine ? (
                <>
                  {w && w.reason !== 'stuck' && w.reason !== 'confirm' && (
                    <label className="actions__item">
                      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                      <span>Anmeldung für spätere Läufe dieses Agenten merken (höchstens 30 Tage; das Passwort nie)</span>
                    </label>
                  )}
                  <button className="btn btn--primary" onClick={() => void guard(() => api.giveBack(id, remember && !!w && w.reason !== 'stuck' && w.reason !== 'confirm'))}>
                    Zurückgeben
                  </button>
                </>
              ) : (
                !w && (
                  <button className="btn" onClick={() => void guard(() => api.takeOver(id))}>
                    Übernehmen
                  </button>
                )
              )}
              {screen.state === 'paused' ? (
                <button className="btn" onClick={() => void guard(() => api.resumeScreen(id))}>
                  Fortsetzen
                </button>
              ) : (
                screen.state === 'working' && (
                  <button className="btn btn--ghost" onClick={() => void guard(() => api.pauseScreen(id))}>
                    Anhalten
                  </button>
                )
              )}
              <button className="btn btn--ghost" onClick={() => window.confirm('Browser schließen? Der Agent kann dann dort nicht weiterarbeiten.') && void guard(() => api.stopScreen(id))}>
                Stoppen
              </button>
            </div>
          )}

          <h2 className="section-title mono">VERLAUF</h2>
          <ul className="mono">
            {screen.events.map((e, i) => (
              <li key={i}>
                {when(e.at)} · {EVENT[e.type] ?? e.type}
                {typeof e.detail?.url === 'string' ? ` · ${e.detail.url}` : ''}
                {typeof e.detail?.label === 'string' ? ` · ${e.detail.label}` : ''}
                {typeof e.detail?.what === 'string' ? ` · ${e.detail.what}` : ''}
                {typeof e.detail?.reason === 'string' && e.type !== 'needs_person' ? ` · ${e.detail.reason}` : ''} · {e.actor}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
