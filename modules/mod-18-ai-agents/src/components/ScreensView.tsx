import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Screen, type ScreenState, type ScreenSummary } from '../api';
import { Head, makeGuard, when } from './common';
import { said, t, tx } from '../i18n';

const STATE: Record<ScreenState, string> = {
  working: t('Agent is working'),
  needs_person: t('Waits for you'),
  confirm: t('Waits for your yes'),
  taken_over: t('You are in control'),
  paused: t('Stopped{#browser}'),
  closed: t('Ended'),
};
// The run badges' colours: waiting for me, under way, done.
const TONE: Record<ScreenState, string> = { working: 'run-running', needs_person: 'run-queued', confirm: 'run-queued', taken_over: 'run-running', paused: 'run-cancelled', closed: 'run-succeeded' };

function Badge({ state }: { state: ScreenState }) {
  return <span className={`badge badge--${TONE[state]} mono`}>{STATE[state]}</span>;
}

const EVENT: Record<string, string> = {
  opened: t('Browser opened'),
  visited: t('Page opened'),
  refused: t('Refused by the rule'),
  action: t('Action'),
  needs_person: t('Waits for you'),
  confirm_asked: t('Asks for your yes'),
  confirmed: t('Said yes'),
  not_sent: t('Not sent, the page had changed'),
  signed_in: t('Sign-in'),
  declined: t('Said no'),
  taken_over: t('Taken over'),
  given_back: t('Given back'),
  login_site_confirmed: t('Sign-in website confirmed by the person'),
  paused: t('Stopped{#browser}'),
  resumed: t('Resumed'),
  closed: t('Ended'),
};

/** Why the agent waits, one whole sentence each: no language builds it from the same pieces. */
function waitsFor(reason: string, host: string | null) {
  const at = host === null ? null : { host: <strong className="mono">{host}</strong> };
  if (reason === 'login') return at ? tx('The agent waits for you to take over and sign in at {host}.', at) : t('The agent waits for you to take over and sign in.');
  if (reason === 'second_factor') return at ? tx('The agent waits for you to take over and enter the second factor at {host}.', at) : t('The agent waits for you to take over and enter the second factor.');
  if (reason === 'captcha') return at ? tx('The agent waits for you to take over and solve a captcha at {host}.', at) : t('The agent waits for you to take over and solve a captcha.');
  return at ? tx('The agent waits for you to take over and help it on at {host}.', at) : t('The agent waits for you to take over and help it on.');
}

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
      <Head eyebrow={t('BROWSER')} title={t('My agents’ browsers')} />
      <p className="field__hint">
        {t('Where an agent works in the browser, only you watch. You do the signing in, codes and captchas yourself; it sends, downloads and pays only after your yes.')}
      </p>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {data && !data.available && <div className="notice">{t('No browser service is set up (BROWSER_URL is missing).')}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Run')}</th>
              <th>{t('Status')}</th>
              <th>{t('Opened')}</th>
            </tr>
          </thead>
          <tbody>
            {data?.screens.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={4}>
                  {t('No browser yet.')}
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
    queue.current = queue.current.then(() => api.screenInput(id, event)).catch((err) => setError(said((err as Error).message)));
  };

  const w = screen?.waiting;
  return (
    <section>
      <button className="backlink mono" onClick={back}>
        {t('← BROWSER')}
      </button>
      <Head eyebrow={t('BROWSER #{id}', { id })} title={screen?.host ?? '…'}>
        {screen?.run_id && (
          <button className="btn btn--ghost" onClick={() => openRun(screen.run_id!)}>
            {t('Run #{id}', { id: screen.run_id })}
          </button>
        )}
      </Head>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {screen && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">{t('STATUS')}</div>
              <div className="stat__value">
                <Badge state={screen.state} />
              </div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('ADDRESS')}</div>
              <div className="stat__value mono">{screen.url ?? '—'}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('CLOSES AT THE LATEST')}</div>
              <div className="stat__value mono">{when(screen.closes_at)}</div>
            </div>
          </div>

          {w?.reason === 'confirm' && (
            <div className="notice">
              <p>
                {tx('The agent wants to: {action}', { action: <strong>{w.what}</strong> })}
              </p>
              {w.sending?.to && (
                <p>
                  {tx('Goes to: {address}', { address: <span className="mono screen__address">{w.sending.to}</span> })}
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
                  {t('Yes, do it')}
                </button>
                <button className="btn btn--ghost" onClick={() => void guard(() => api.confirmScreen(id, false))}>
                  {t('No')}
                </button>
              </div>
            </div>
          )}
          {w && w.reason !== 'confirm' && !mine && (
            <div className="notice">
              <p>
                {waitsFor(w.reason, w.host)}
                {w.what ? ` ${w.what}` : ''}
              </p>
              {w.login_allowed === false && (
                <label className="field">
                  <span className="field__hint">
                    {t('{host} is not on the list of sign-in websites. Check the address above closely — a fake page can steal your password. Whether you may confirm it yourself was decided by the administration.', { host: w.host ?? '—' })}
                  </span>
                  <span>
                    <input type="checkbox" checked={siteChecked} onChange={(e) => setSiteChecked(e.target.checked)} /> {t('The address is the real one.')}
                  </span>
                </label>
              )}
              <button className="btn btn--primary" onClick={() => void guard(() => api.takeOver(id, siteChecked))}>
                {t('Take over')}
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
                alt={t('The agent’s browser')}
                className="screen__picture"
                onClick={(e) => mine && send({ type: 'click', ...point(e) })}
                onWheel={(e) => mine && send({ type: 'scroll', ...point(e), dy: Math.round(e.deltaY) })}
              />
            ) : (
              <div className="field__hint">{closed ? t('The browser is closed.') : t('Loading the picture…')}</div>
            )}
          </div>
          {mine &&
            screen.sign_in_pages
              ?.filter((p) => !p.allowed)
              .map((p) => (
                <div className="notice" key={p.host}>
                  <p>
                    {tx('{host} asks for a sign-in and is not on the list of sign-in websites. Typing is blocked here: a fake page can steal your password. Check the address above closely. Whether you may confirm it yourself was decided by the administration.', {
                      host: <strong className="mono">{p.host}</strong>,
                    })}
                  </p>
                  <button className="btn btn--ghost" onClick={() => void guard(() => api.takeOver(id, true))}>
                    {t('The address is the real one')}
                  </button>
                </div>
              ))}
          {mine && <p className="field__hint">{t('You are in control of the browser: clicks and typing go straight to the page. The agent sees nothing until you give it back.')}</p>}

          {!closed && (
            <div className="form__actions">
              {mine ? (
                <>
                  {w && w.reason !== 'stuck' && w.reason !== 'confirm' && (
                    <label className="actions__item">
                      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                      <span>{t('Remember the sign-in for later runs of this agent (at most 30 days; never the password)')}</span>
                    </label>
                  )}
                  <button className="btn btn--primary" onClick={() => void guard(() => api.giveBack(id, remember && !!w && w.reason !== 'stuck' && w.reason !== 'confirm'))}>
                    {t('Give back')}
                  </button>
                </>
              ) : (
                !w && (
                  <button className="btn" onClick={() => void guard(() => api.takeOver(id))}>
                    {t('Take over')}
                  </button>
                )
              )}
              {screen.state === 'paused' ? (
                <button className="btn" onClick={() => void guard(() => api.resumeScreen(id))}>
                  {t('Resume')}
                </button>
              ) : (
                screen.state === 'working' && (
                  <button className="btn btn--ghost" onClick={() => void guard(() => api.pauseScreen(id))}>
                    {t('Pause{#verb}')}
                  </button>
                )
              )}
              <button className="btn btn--ghost" onClick={() => window.confirm(t('Close the browser? The agent then cannot go on working there.')) && void guard(() => api.stopScreen(id))}>
                {t('Stop')}
              </button>
            </div>
          )}

          <h2 className="section-title mono">{t('HISTORY')}</h2>
          <ul className="mono">
            {screen.events.map((e, i) => (
              <li key={i}>
                {when(e.at)} · {EVENT[e.type] ?? e.type}
                {typeof e.detail?.url === 'string' ? ` · ${e.detail.url}` : ''}
                {typeof e.detail?.label === 'string' ? ` · ${e.detail.label}` : ''}
                {typeof e.detail?.what === 'string' ? ` · ${e.detail.what}` : ''}
                {typeof e.detail?.reason === 'string' && e.type !== 'needs_person' ? ` · ${said(e.detail.reason)}` : ''} · {e.actor}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
