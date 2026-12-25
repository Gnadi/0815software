import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, boardName, inWords, type Catalogue } from './api';
import { LanguagePicker } from './components/LanguagePicker';
import { t, tx, verbatim } from './i18n';
import { Login } from './components/Login';
import { signedOut } from './session';
import { useView, type Screens } from './view';
import { Board } from './components/Board';
import { PaneFrame } from './components/PaneFrame';
import { Sheet } from './components/Sheet';
import { PanePicker } from './components/PanePicker';
import type { Board as BoardModel, PanePlacement } from '../shared/types';
import { forgetOffline, inLanguage, isOffline, keepOffline, readOffline, signOutOfModules } from './frame';
import { Account } from './components/Account';
import { Inbox } from './components/Inbox';
import { moduleNamed, useWanted } from './wanted';
import { accountApi, disablePush, setBadge } from './account-api';

/** What the installed app keeps to open without a connection (src/frame.ts) — the arrangement, no data. */
const OFFLINE_KEY = 'mosaic.offline';
interface KeptOffline {
  me: string;
  catalogue: Catalogue;
  boards: BoardModel[];
  active: number | null;
}

/** The board, or a module opened over it — with an address, so Back closes it. */
type View = { name: 'board' } | { name: 'module'; id: string; path?: string };
const SCREENS: Screens<View> = { board: [], module: ['id', 'path?'] };

/** A phone: one module at a time, full screen, and a bar to switch. */
const NARROW = '(max-width: 700px)';
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const change = () => setNarrow(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}

/**
 * The Mosaic: boards of panes, each pane a whole module.
 *
 * Deliberately thin. There is no data-loading loop, no polling and no refresh
 * cycle, because this module displays nothing of its own — every pane is a live
 * application in a frame, keeping itself current the way it always did. What
 * this component owns is the arrangement: which board, which panes, and where.
 */
export function App() {
  const [ready, setReady] = useState(false);
  const [loggedOut, setLoggedOut] = useState(false);
  const [bootError, setBootError] = useState('');

  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [me, setMe] = useState('');
  const [boards, setBoards] = useState<BoardModel[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad?: boolean; undo?: () => void } | null>(null);
  const toastTimer = useRef<number>(undefined);
  /** Started without a connection: the arrangement from this device, panes that can open offline. */
  const [offline, setOffline] = useState(false);
  const narrow = useNarrow();
  /** On a phone, the pane on screen. */
  const [shown, setShown] = useState<number | null>(null);
  /** The account page or "waiting for you", over the board. */
  const [sheet, setSheet] = useState<'account' | 'inbox' | null>(null);
  /** A module opened over the board: one record of it, or one that has no pane here. */
  const { view, setView, restart } = useView<View>(SCREENS, { name: 'board' });
  const focus = view.name === 'module' ? view.id : null;
  /** What waits for this person across the modules — the badge's number. */
  const [waiting, setWaiting] = useState<number | null>(null);

  const say = useCallback((text: string, bad = false, undo?: () => void) => {
    setToast({ text, bad, undo });
    // Or the timer of the message before would take this one away.
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), undo ? 12_000 : 4000);
  }, []);

  const guard = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof ApiError && err.status === 401) {
        setLoggedOut(true);
        return;
      }
      say(err instanceof ApiError ? err.message : fallback, true);
    },
    [say],
  );

  const loadBoards = useCallback(async () => {
    const { boards: rows, preferences } = await api.boards();
    setBoards(rows);
    // The arrangement this device opens with when there is no connection.
    const kept = readOffline<KeptOffline>(OFFLINE_KEY);
    if (kept) keepOffline<KeptOffline>(OFFLINE_KEY, { ...kept, boards: rows, active: preferences.active_board });
    setActiveId((current) => {
      if (current !== null && rows.some((b) => b.id === current)) return current;
      const preferred = preferences.active_board;
      if (preferred !== null && rows.some((b) => b.id === preferred)) return preferred;
      return rows[0]?.id ?? null;
    });
  }, []);

  const boot = useCallback(async () => {
    try {
      setBootError('');
      const { username } = await api.me();
      setMe(username);
      setLoggedOut(false);
      const cat = await api.catalogue();
      keepOffline<KeptOffline>(OFFLINE_KEY, { me: username, catalogue: cat, boards: [], active: null });
      await loadBoards();
      setCatalogue(inWords(cat));
      setOffline(false);
      setReady(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setLoggedOut(true);
        return;
      }
      const kept = readOffline<KeptOffline>(OFFLINE_KEY);
      if (isOffline(err) && kept) {
        setMe(kept.me);
        setCatalogue(inWords(kept.catalogue));
        setBoards(kept.boards);
        setActiveId(kept.active ?? kept.boards[0]?.id ?? null);
        setOffline(true);
        setReady(true);
        return;
      }
      // Never re-thrown into a floating promise: that leaves the screen on
      // LOADING… for ever with nothing said and nothing to click.
      setBootError(err instanceof Error ? err.message : t('Something went wrong starting the board'));
    }
  }, [loadBoards]);

  useEffect(() => {
    void boot();
  }, [boot]);

  // Back online: start again, and every pane gets its ticket.
  useEffect(() => {
    if (!offline) return;
    const up = () => void boot();
    window.addEventListener('online', up);
    return () => window.removeEventListener('online', up);
  }, [offline, boot]);

  const recount = useCallback(() => {
    accountApi
      .inboxCount()
      .then(({ count }) => {
        setWaiting(count);
        setBadge(count);
      })
      .catch(() => setWaiting(null));
  }, []);

  // The badge follows what the modules count: on start, when the app comes
  // back into view, and every few minutes while it is open.
  useEffect(() => {
    if (!ready || offline) return;
    recount();
    const visible = () => document.visibilityState === 'visible' && recount();
    document.addEventListener('visibilitychange', visible);
    const timer = window.setInterval(recount, 5 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      window.clearInterval(timer);
    };
  }, [ready, offline, recount]);

  /**
   * Open a module. One record of it opens over the board, in a frame of its
   * own: the pane may hold work of its own, which must stay as it is. The
   * module as such is its pane, if this board has one.
   */
  const openModule = useCallback(
    (moduleId: string, path: string, fromNotification = false) => {
      setSheet(null);
      const peer = catalogue?.modules.find((m) => m.id === moduleId);
      if (peer && !peer.embeddable && peer.publicUrl) {
        // It signs in its own users and cannot be framed. After a notification
        // it takes this tab: the browser blocks a new one that no click asked for.
        if (fromNotification) window.location.assign(`${peer.publicUrl}${inLanguage(path)}`);
        else window.open(`${peer.publicUrl}${inLanguage(path)}`, '_blank', 'noopener');
        return;
      }
      const pane = path === '/' ? boards.find((b) => b.id === activeId)?.panes.find((p) => p.module_id === moduleId) : undefined;
      if (pane && narrow) setShown(pane.id);
      else if (!pane) setView({ name: 'module', id: moduleId, path });
    },
    [boards, activeId, catalogue, narrow, setView],
  );

  // A tapped notification opens the record it is about (src/wanted.ts).
  useWanted(ready && !loggedOut, ({ module, path }) => {
    const about = moduleNamed(catalogue?.modules ?? [], module);
    if (about) openModule(about.id, path, true);
  });

  const signOut = useCallback(() => {
    // A shared phone must stop showing this person's notifications too.
    void disablePush()
      .catch(() => undefined)
      .then(() => signedOut(api.logout))
      .then(async (out) => {
        if (!out) return;
        await signOutOfModules(catalogue?.modules ?? []).catch(() => undefined);
        forgetOffline(OFFLINE_KEY);
        restart();
        setReady(false);
        setLoggedOut(true);
      });
  }, [catalogue, restart]);

  /** Changes to the arrangement need the server; offline, they are refused with a word. */
  const online = useCallback(
    (work: () => void) => {
      if (offline) say(t('Offline — the arrangement can be changed when the connection is back'), true);
      else work();
    },
    [offline, say],
  );

  const active = boards.find((b) => b.id === activeId) ?? null;

  const addPane = useCallback(
    async (moduleId: string) => {
      if (!active) return;
      try {
        await api.addPane(active.id, moduleId);
        await loadBoards();
        setPicking(false);
      } catch (err) {
        guard(err, t('Could not add that module'));
      }
    },
    [active, guard, loadBoards],
  );

  const removePane = useCallback(
    async (paneId: number) => {
      if (!active) return;
      try {
        const gone = active.panes.find((p) => p.id === paneId);
        await api.removePane(active.id, paneId);
        await loadBoards();
        if (!gone) return;
        const { module_id, x, y, w, h } = gone;
        say(t('REMOVED FROM THIS BOARD'), false, () => {
          setToast(null);
          api
            .addPane(active.id, module_id, { x, y, w, h })
            .then(loadBoards)
            .catch((err: unknown) => guard(err, t('Could not put the pane back')));
        });
      } catch (err) {
        guard(err, t('Could not remove that pane'));
      }
    },
    [active, guard, loadBoards, say],
  );

  const saveLayout = useCallback(
    async (placements: PanePlacement[]) => {
      if (!active) return;
      // On screen at once: the next arrow key counts from here, not from what
      // the server still answers with.
      setBoards((current) =>
        current.map((board) =>
          board.id !== active.id
            ? board
            : {
                ...board,
                panes: board.panes.map((pane) => {
                  const p = placements.find((it) => it.id === pane.id);
                  return p ? { ...pane, x: p.x, y: p.y, w: p.w, h: p.h } : pane;
                }),
              },
        ),
      );
      try {
        await api.saveLayout(active.id, placements);
      } catch (err) {
        guard(err, t('Could not save the arrangement'));
        void loadBoards();
      }
    },
    [active, guard, loadBoards],
  );

  if (loggedOut) return <Login onSuccess={() => void boot()} />;
  if (!ready && bootError) {
    return (
      <div className="boot mono">
        <p className="boot__error" role="alert">{bootError}</p>
        <button className="btn btn--primary" onClick={() => void boot()}>
          {t('TRY AGAIN')}
        </button>
      </div>
    );
  }
  if (!ready) return <div className="boot mono">{t('LOADING…')}</div>;

  const moduleOf = (id: string) => catalogue?.modules.find((m) => m.id === id);

  return (
    <div className="ws">
      <header className="ws__bar">
        <div className="ws__brand mono">
          <span>{verbatim('MOD-16')}</span>
          <strong>{t('MOSAIC')}</strong>
        </div>

        <nav className="ws__tabs">
          {boards.map((board) => (
            <button
              key={board.id}
              className={`ws__tab mono${board.id === activeId ? ' is-active' : ''}`}
              onClick={() => {
                setActiveId(board.id);
                void api.setActiveBoard(board.id).catch(() => undefined);
              }}
              onDoubleClick={() => {
                const name = window.prompt(t('Rename this board'), boardName(board))?.trim();
                if (name) void api.renameBoard(board.id, name).then(loadBoards).catch((e) => guard(e, t('Rename failed')));
              }}
              title={t('Double-click to rename')}
            >
              {boardName(board).toUpperCase()}
            </button>
          ))}
          <button
            className="ws__tab mono"
            title={t('New board')}
            onClick={() => {
              const name = window.prompt(t('Name the new board'))?.trim();
              if (name) void api.createBoard(name).then(loadBoards).catch((e) => guard(e, t('Could not create the board')));
            }}
          >
            +
          </button>
        </nav>

        <span className="ws__spacer" />

        {offline && <span className="ws__offline mono">{t('OFFLINE')}</span>}
        <button className="ws__tab mono" onClick={() => online(() => setPicking(true))}>
          {t('ADD PANE')}
        </button>
        {boards.length > 1 && active && (
          <button
            className="ws__tab mono"
            title={t('Delete this board')}
            onClick={() => {
              if (!window.confirm(t('Delete the board “{name}”?', { name: boardName(active) }))) return;
              void api.deleteBoard(active.id).then(loadBoards).catch((e) => guard(e, t('Could not delete the board')));
            }}
          >
            {t('✕ BOARD')}
          </button>
        )}
        {!offline && (
          <button className="ws__tab mono" onClick={() => setSheet('inbox')} title={t('What waits for you in the modules')}>
            {waiting !== null ? t('WAITING · {count}', { count: waiting }) : t('WAITING')}
          </button>
        )}
        {!offline && (
          <button className="ws__tab mono" onClick={() => setSheet('account')}>
            {t('ACCOUNT')}
          </button>
        )}
        <button className="ws__tab mono" onClick={signOut} title={t('Signs you out of every module opened here, too')}>
          {t('SIGN OUT · {me}', { me })}
        </button>
        <span className="ws__lang">
          <LanguagePicker />
        </span>
      </header>

      {catalogue && !catalogue.identity_configured && (
        /*
         * Without PS-01 every operator authenticates as the same account, so
         * they share one set of boards — and every pane hands that one identity
         * to the module it frames. Stated rather than left to be discovered.
         */
        <div className="ws__notice mono">
          <strong>{t('NO IDENTITY PROVIDER.')}</strong>{' '}
          {tx('Everyone signs in as {me}, so boards are shared and every module a pane opens is opened as that one account. Set {url} and {org} to give people separate boards and their own names.', {
            me: <code>{me}</code>,
            url: <code>IDENTITY_URL</code>,
            org: <code>IDENTITY_ORG</code>,
          })}
        </div>
      )}

      {active && active.panes.length === 0 && (
        <p className="ws__empty mono">
          {tx('THIS BOARD IS EMPTY — {add} TO PUT A MODULE ON IT', {
            add: (
              <button className="ws__link mono" onClick={() => setPicking(true)}>
                {t('ADD A PANE')}
              </button>
            ),
          })}
        </p>
      )}

      {active && narrow && active.panes.length > 0 && (
        <div className="phone">
          {/* Every pane stays mounted, so switching keeps each module where it was. */}
          {active.panes.map((pane) => (
            <div key={pane.id} className={`phone__pane${(shown ?? active.panes[0]!.id) === pane.id ? ' is-shown' : ''}`}>
              <PaneFrame module={moduleOf(pane.module_id)} offline={offline} />
            </div>
          ))}
          <nav className="phone__tabs">
            {active.panes.map((pane) => (
              <button
                key={pane.id}
                className={`phone__tab mono${(shown ?? active.panes[0]!.id) === pane.id ? ' is-active' : ''}`}
                onClick={() => setShown(pane.id)}
              >
                {(moduleOf(pane.module_id)?.label ?? pane.module_id).toUpperCase()}
              </button>
            ))}
          </nav>
        </div>
      )}

      {active && !narrow && (
        <Board
          panes={active.panes}
          onLayout={(placements) => online(() => void saveLayout(placements))}
          onRemove={(id) => online(() => void removePane(id))}
          title={(pane) => {
            const peer = moduleOf(pane.module_id);
            return { source: peer?.n ?? 'MOD-??', label: peer?.label ?? pane.module_id };
          }}
        >
          {(pane) => <PaneFrame module={moduleOf(pane.module_id)} offline={offline} />}
        </Board>
      )}

      {picking && catalogue && (
        <PanePicker
          modules={catalogue.modules}
          onAdd={(moduleId) => void addPane(moduleId)}
          onClose={() => setPicking(false)}
        />
      )}

      {sheet === 'account' && <Account onClose={() => setSheet(null)} onSignInAgain={signOut} />}
      {sheet === 'inbox' && (
        <Inbox
          onOpen={openModule}
          onClose={() => {
            setSheet(null);
            recount();
          }}
        />
      )}
      {focus && (
        <Sheet
          className="sheet sheet--frame"
          label={moduleOf(focus)?.label ?? focus}
          onClose={() => {
            setView({ name: 'board' });
            recount();
          }}
        >
          <div className="sheet__head">
            <h2 className="sheet__title mono">{(moduleOf(focus)?.label ?? focus).toUpperCase()}</h2>
            <button
              className="btn mono"
              onClick={() => {
                setView({ name: 'board' });
                recount();
              }}
              aria-label={t('Close')}
            >
              ✕
            </button>
          </div>
          <PaneFrame module={moduleOf(focus)} view={view} path={view.name === 'module' ? view.path : undefined} />
        </Sheet>
      )}

      {toast && (
        <div className={`toast mono${toast.bad ? ' toast--bad' : ''}`} role={toast.bad ? 'alert' : 'status'}>
          {toast.text}
          {toast.undo && (
            <button type="button" className="toast__undo" autoFocus onClick={toast.undo}>
              {t('UNDO')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
