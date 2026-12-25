import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, boardName, inWords, type Catalogue } from './api';
import { Board } from './components/Board';
import { ContextBar } from './components/ContextBar';
import { LanguagePicker } from './components/LanguagePicker';
import { said, t, tx, verbatim } from './i18n';
import { fmtTime } from './when';
import { Login } from './components/Login';
import { signedOut } from './session';
import { useView, type Screens } from './view';
import { WidgetBody } from './components/WidgetBody';
import { Sheet } from './components/Sheet';
import { WidgetPicker } from './components/WidgetPicker';
import type { ActivityEvent, Board as BoardModel, PeerSummary, ShellContext, Widget, WidgetPlacement } from '../shared/types';
import { forgetOffline, inLanguage, isOffline, keepOffline, offlineUrl, readOffline, signOutOfModules } from './frame';
import { moduleNamed, useWanted } from './wanted';
import { Account } from './components/Account';
import { Inbox } from './components/Inbox';
import { ModuleFrame } from './components/ModuleFrame';
import { accountApi, disablePush, setBadge } from './account-api';

/**
 * The Workspace shell.
 *
 * One screen: a bar with the boards and the shared context, a grid of widgets,
 * and a full-screen frame when a module is opened inside it (src/view.ts: Back
 * closes it).
 *
 * The refresh rule is the one worth stating: changing the context re-fetches
 * every summary, because the context is the question every widget is answering.
 * Nothing is cached between refreshes; a figure on this board is always one the
 * owning module produced just now.
 */

/**
 * How often an open board re-asks every module.
 *
 * Sixty seconds is chosen against the modules, not the reader: these are
 * SQLite-backed services and a board fans out to all of them at once. Faster
 * would buy very little — these figures change on the scale of a working day —
 * and would cost every module in the stack.
 */
const REFRESH_MS = 60_000;

/** The board, or a module opened over it — with an address, so Back closes it and a reload opens it again. */
type View = { name: 'board' } | { name: 'module'; id: string; path?: string };
const SCREENS: Screens<View> = { board: [], module: ['id', 'path?'] };

interface Embed {
  moduleId: string;
  label: string;
  url: string;
}

/** What the installed app keeps to open without a connection (src/frame.ts) — no figures. */
const OFFLINE_KEY = 'workspace.offline';
interface KeptOffline {
  me: string;
  catalogue: Catalogue;
}

export function App() {
  const { view, setView, restart } = useView<View>(SCREENS, { name: 'board' });
  const [ready, setReady] = useState(false);
  /** Started without a connection: no figures, only the modules that open from the browser's copy. */
  const [offline, setOffline] = useState(false);
  const [loggedOut, setLoggedOut] = useState(false);
  /** Why the board could not start, when it could not. */
  const [bootError, setBootError] = useState('');

  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  /** Who this session belongs to — shown by the no-identity notice below. */
  const [me, setMe] = useState('');
  const [boards, setBoards] = useState<BoardModel[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [context, setContext] = useState<ShellContext>({});
  const [summaries, setSummaries] = useState<PeerSummary[]>([]);
  /** When the figures on screen were read, and whether the last try to renew them failed. */
  const [figures, setFigures] = useState<{ at: string | null; stale: boolean }>({ at: null, stale: false });
  const figuresAsked = useRef(0);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [activityConfigured, setActivityConfigured] = useState(false);
  /** Does this board still hold a PS-01 identity to read the trail with? */
  const [activityReadable, setActivityReadable] = useState(true);

  const [picking, setPicking] = useState(false);
  const [embed, setEmbed] = useState<Embed | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean; undo?: () => void } | null>(null);
  const toastTimer = useRef<number>(undefined);
  /** The account page or "waiting for you", over the board. */
  const [sheet, setSheet] = useState<'account' | 'inbox' | null>(null);
  /** What waits for this person across the modules — the badge's number. */
  const [waiting, setWaiting] = useState<number | null>(null);

  const say = useCallback((text: string, bad = false, undo?: () => void) => {
    setToast({ text, bad, undo });
    // Or the timer of the message before would take this one away.
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), undo ? 12_000 : bad ? 6000 : 3500);
  }, []);

  const onAuthLost = useCallback(() => {
    setReady(false);
    setLoggedOut(true);
  }, []);

  /** Anything that fails with a 401 means the session went; everything else is a toast. */
  const guard = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else say(err instanceof Error ? err.message : fallback, true);
    },
    [onAuthLost, say],
  );

  const loadBoards = useCallback(async () => {
    const { boards: loaded, preferences } = await api.boards();
    setBoards(loaded);
    setContext(preferences.context);
    setActiveId((current) => {
      if (current !== null && loaded.some((b) => b.id === current)) return current;
      const preferred = loaded.find((b) => b.id === preferences.active_board);
      return (preferred ?? loaded[0])?.id ?? null;
    });
  }, []);

  const loadWidgetData = useCallback(async () => {
    // Both fail soft: the board renders with whatever arrived, and each widget
    // says for itself why it has nothing. A dashboard that refuses to draw
    // because one call failed is the failure mode this avoids.
    const asked = ++figuresAsked.current;
    const [peerResult, activityResult] = await Promise.allSettled([api.summaries(), api.activity()]);
    // Asked again meanwhile, perhaps for another customer: the later answer counts.
    if (asked !== figuresAsked.current) return;
    if (peerResult.status === 'fulfilled') {
      setSummaries(peerResult.value.summaries);
      setFigures({ at: fmtTime(new Date().toISOString()), stale: false });
    } else if (peerResult.reason instanceof ApiError && peerResult.reason.status === 401) {
      onAuthLost();
      return;
    } else {
      // The old figures stay — and say how old they are.
      setFigures((f) => ({ ...f, stale: true }));
    }
    if (activityResult.status === 'fulfilled') {
      setActivity(activityResult.value.events);
      // Whether PS-07 is wired is the SERVER's answer. Deriving it on the
      // client from "are there any modules" made it always true, so an unwired
      // audit log rendered as an empty feed rather than an unconfigured one.
      setActivityConfigured(activityResult.value.configured);
      setActivityReadable(activityResult.value.readable);
    }
  }, [onAuthLost]);

  const boot = useCallback(async () => {
    try {
      setBootError('');
      const { username } = await api.me();
      setMe(username);
      setLoggedOut(false);
      const [cat] = await Promise.all([api.catalogue(), loadBoards()]);
      setCatalogue(inWords(cat));
      setOffline(false);
      keepOffline<KeptOffline>(OFFLINE_KEY, { me: username, catalogue: cat });
      setReady(true);
      void loadWidgetData();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setLoggedOut(true);
        return;
      }
      const kept = readOffline<KeptOffline>(OFFLINE_KEY);
      if (isOffline(err) && kept) {
        setMe(kept.me);
        setCatalogue(inWords(kept.catalogue));
        setOffline(true);
        setReady(true);
        return;
      }
      // Anything else — this module's own API answering 500, or the browser
      // losing the network between mount and the first response — used to be
      // re-thrown into a `void boot()` with no catch. That rejection went
      // nowhere and no state changed, so the board sat on LOADING… forever
      // with nothing said and nothing to click. A dashboard is read during
      // incidents; being permanently blank during one is the worst moment for
      // it, and a refresh was the only way out.
      setBootError(err instanceof Error ? err.message : t('Something went wrong starting the board'));
    }
  }, [loadBoards, loadWidgetData]);

  useEffect(() => {
    void boot();
  }, [boot]);

  // Back online: start again, with figures and tickets.
  useEffect(() => {
    if (!offline) return;
    const up = () => void boot();
    window.addEventListener('online', up);
    return () => window.removeEventListener('online', up);
  }, [offline, boot]);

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
        onAuthLost();
      });
  }, [catalogue, onAuthLost, restart]);

  /**
   * Keep the board current on its own.
   *
   * A dashboard is left open. Without this it would sit showing this morning's
   * figures looking perfectly current, which is the characteristic way a
   * dashboard lies.
   *
   * Only while the tab is VISIBLE, and once immediately on becoming visible
   * again. A board on a background tab is being read by nobody, and every tick
   * of it is a round of requests to every module in the stack — so the pause is
   * as much for the modules as for this page. The server collapses simultaneous
   * refreshes into one fan-out per module (`server/peers.ts`).
   */
  useEffect(() => {
    if (!ready) return;

    const refreshIfVisible = (): void => {
      if (document.visibilityState === 'visible') void loadWidgetData();
    };
    const timer = setInterval(refreshIfVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [ready, loadWidgetData]);

  const active = useMemo(() => boards.find((b) => b.id === activeId) ?? null, [boards, activeId]);

  const moduleMap = useMemo(
    () => new Map((catalogue?.modules ?? []).map((m) => [m.id, m])),
    [catalogue],
  );
  const summaryMap = useMemo(() => new Map(summaries.map((s) => [s.module, s])), [summaries]);

  // ── Actions on the board ────────────────────────────────────────────
  const changeContext = useCallback(
    async (next: ShellContext) => {
      setContext(next);
      try {
        await api.setContext(next);
        // The context is the question; re-ask it of every module.
        await loadWidgetData();
      } catch (err) {
        guard(err, t('Could not save the context'));
      }
    },
    [guard, loadWidgetData],
  );

  const saveLayout = useCallback(
    async (placements: WidgetPlacement[]) => {
      if (!active) return;
      // Optimistic: the drag already happened on screen, and re-rendering from
      // the server would make a released widget visibly jump back and forth.
      setBoards((current) =>
        current.map((board) =>
          board.id !== active.id
            ? board
            : {
                ...board,
                widgets: board.widgets.map((w) => {
                  const p = placements.find((it) => it.id === w.id);
                  return p ? { ...w, x: p.x, y: p.y, w: p.w, h: p.h } : w;
                }),
              },
        ),
      );
      try {
        await api.saveLayout(active.id, placements);
      } catch (err) {
        guard(err, t('Could not save the layout'));
        void loadBoards();
      }
    },
    [active, guard, loadBoards],
  );

  const addWidget = useCallback(
    async (widget: Record<string, unknown>) => {
      if (!active) return;
      try {
        // Drop it below everything already there, so a new widget never lands
        // on top of one someone placed deliberately.
        const y = active.widgets.reduce((max, w) => Math.max(max, w.y + w.h), 0);
        await api.addWidget(active.id, { ...widget, x: 0, y });
        await loadBoards();
      } catch (err) {
        guard(err, t('Could not add the widget'));
      }
    },
    [active, guard, loadBoards],
  );

  const removeWidget = useCallback(
    async (widgetId: number) => {
      if (!active) return;
      try {
        const gone = active.widgets.find((w) => w.id === widgetId);
        await api.removeWidget(active.id, widgetId);
        await loadBoards();
        if (!gone) return;
        const { kind, module_id, widget_key, x, y, w, h } = gone;
        say(t('REMOVED FROM THIS BOARD'), false, () => {
          setToast(null);
          api
            .addWidget(active.id, { kind, module_id, widget_key, x, y, w, h })
            .then(loadBoards)
            .catch((err: unknown) => guard(err, t('Could not put the widget back')));
        });
      } catch (err) {
        guard(err, t('Could not remove the widget'));
      }
    },
    [active, guard, loadBoards, say],
  );

  /**
   * Open a module at a path — inside the Workspace when it can be framed,
   * in a new tab when it cannot.
   *
   * The two cases are not a fallback but a real distinction: MOD-01, MOD-07 and
   * MOD-09 authenticate their own end users, so the Workspace has no identity to
   * hand them and must not pretend otherwise.
   *
   * After a tapped notification such a module takes this tab: the browser
   * blocks a new one that no click in this page asked for.
   */
  const open = useCallback(
    (moduleId: string, path: string, fromNotification = false) => {
      const module = moduleMap.get(moduleId);
      if (!module) return;
      if (!module.embeddable) {
        if (module.publicUrl && fromNotification) window.location.assign(`${module.publicUrl}${inLanguage(path)}`);
        else if (module.publicUrl) window.open(`${module.publicUrl}${inLanguage(path)}`, '_blank', 'noopener');
        else say(t('{label} has no public URL configured', { label: module.label }), true);
        return;
      }
      setView({ name: 'module', id: moduleId, path });
    },
    [moduleMap, say, setView],
  );

  // Every way into a module — a widget, Back and Forward, a reload — needs a
  // ticket of its own: each works once.
  const shown = useRef<View['name']>('board');
  useEffect(() => {
    if (!ready || offline) return;
    if (view.name === 'board') {
      // A module opened offline has no address, and stays when the connection is back.
      if (shown.current === 'module') setEmbed(null);
      shown.current = 'board';
      return;
    }
    shown.current = 'module';
    let current = true;
    const label = moduleMap.get(view.id)?.label ?? view.id;
    api
      .embedUrl(view.id, view.path ?? '/')
      .then(({ url }) => current && setEmbed({ moduleId: view.id, label, url }))
      .catch((err: unknown) => {
        if (!current) return;
        setView({ name: 'board' });
        guard(err, t('Could not open {label}', { label }));
      });
    return () => {
      current = false;
    };
  }, [view, ready, offline, moduleMap, guard, setView]);

  const closeModule = useCallback(() => {
    setEmbed(null);
    setView({ name: 'board' });
    // Whatever was done in there almost certainly changed a figure.
    void loadWidgetData();
  }, [loadWidgetData, setView]);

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

  // A tapped notification opens the record it is about (src/wanted.ts).
  useWanted(ready && !loggedOut, ({ module, path }) => {
    const about = moduleNamed(catalogue?.modules ?? [], module);
    if (!about) return;
    setSheet(null);
    if (!offline) return open(about.id, path, true);
    const url = offlineUrl(about, path);
    if (url) setEmbed({ moduleId: about.id, label: about.label, url });
  });

  const runAction = useCallback(
    async (actionId: string, itemId: string) => {
      try {
        const { message } = await api.runAction(actionId, itemId);
        say(said(message));
        // Both ends of the action moved: the source lost an item, the target
        // gained one. Re-reading everything is cheaper than reasoning about it.
        await loadWidgetData();
      } catch (err) {
        guard(err, t('The action failed'));
      }
    },
    [guard, loadWidgetData, say],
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

  if (offline) {
    const usable = (catalogue?.modules ?? []).filter((m) => offlineUrl(m));
    return (
      <div className="ws">
        <header className="ws__bar">
          <div className="ws__brand mono">
            <span>{verbatim('MOD-15')}</span>
            <strong>{t('WORKSPACE')}</strong>
          </div>
          <span className="ws__spacer" />
          <button className="ws__tab mono" onClick={() => void boot()}>
            {t('TRY AGAIN')}
          </button>
        </header>
        <div className="ws__notice mono">
          <strong>{t('OFFLINE.')}</strong>{' '}
          {t('The figures need the connection. These modules open from this device’s copy and keep what you enter until the connection is back.')}
        </div>
        <div className="offline__list">
          {usable.length === 0 && <p className="ws__empty mono">{t('NO MODULE HERE WORKS WITHOUT A CONNECTION.')}</p>}
          {usable.map((m) => (
            <button key={m.id} className="offline__module mono" onClick={() => setEmbed({ moduleId: m.id, label: m.label, url: offlineUrl(m)! })}>
              <span>{m.n}</span>
              <strong>{m.label.toUpperCase()}</strong>
              <span>{t('OPEN ↗')}</span>
            </button>
          ))}
        </div>
        {embed && (
          <div className="embed">
            <div className="embed__bar mono">
              <span>{t('{label} · OFFLINE', { label: embed.label.toUpperCase() })}</span>
              <span className="ws__spacer" />
              <button className="ws__tab mono" onClick={() => setEmbed(null)}>
                {t('CLOSE ✕')}
              </button>
            </div>
            <ModuleFrame className="embed__frame" url={embed.url} title={embed.label} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="ws">
      <header className="ws__bar">
        <div className="ws__brand mono">
          <span>{verbatim('MOD-15')}</span>
          <strong>{t('WORKSPACE')}</strong>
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

        <ContextBar
          context={context}
          customersConfigured={catalogue?.customers_configured ?? false}
          onChange={(next) => void changeContext(next)}
        />

        <button className="ws__tab mono" onClick={() => setSheet('inbox')} title={t('What waits for you in the modules')}>
          {waiting !== null ? t('WAITING · {count}', { count: waiting }) : t('WAITING')}
        </button>
        <button className="ws__tab mono" onClick={() => setSheet('account')}>
          {t('ACCOUNT')}
        </button>
        <button className="ws__tab mono" onClick={() => setPicking(true)}>
          {t('ADD WIDGET')}
        </button>
        <button className="ws__tab mono" onClick={() => void loadWidgetData()} title={t('Re-read every module')}>
          {t('REFRESH')}
        </button>
        {boards.length > 1 && active && (
          <button
            className="ws__tab mono"
            onClick={() => {
              if (window.confirm(t('Delete the board “{name}”?', { name: boardName(active) }))) {
                void api.deleteBoard(active.id).then(loadBoards).catch((e) => guard(e, t('Could not delete the board')));
              }
            }}
          >
            {t('DELETE BOARD')}
          </button>
        )}
        <button
          className="ws__tab mono"
          onClick={signOut}
          title={t('Signs you out of every module opened here, too')}
        >
          {t('LOG OUT ↗')}
        </button>
        <span className="ws__lang">
          <LanguagePicker />
        </span>
      </header>

      {catalogue && !catalogue.identity_configured && (
        /*
         * Without PS-01 this module has exactly one account that can sign in,
         * so everyone here IS the same person as far as the stack is concerned:
         * one set of boards, one context, and every cross-module action
         * recorded against that one account in the module it touched.
         *
         * Nothing is broken by it — but a shared board and someone else's name
         * on your invoice are both surprises, and a dashboard should not let
         * you discover them. Shown once, quietly, and not dismissible: it stops
         * being true the moment IDENTITY_URL is set.
         */
        <div className="ws__notice mono">
          <strong>{t('NO IDENTITY PROVIDER.')}</strong>{' '}
          {tx('Everyone signs in as {me}, so boards, the customer filter and cross-module actions are shared — and modules record those actions under that one account. Set {url} and {org} to give people separate boards and their own names.', {
            me: <code>{me}</code>,
            url: <code>IDENTITY_URL</code>,
            org: <code>IDENTITY_ORG</code>,
          })}
        </div>
      )}

      {figures.stale && (
        <div className="ws__notice mono" role="status">
          <strong>{figures.at ? t('FIGURES FROM {at}.', { at: figures.at }) : t('NO FIGURES.')}</strong>{' '}
          {t('The last refresh failed; the board tries again every minute.')}
        </div>
      )}

      {active && (
        <Board
          widgets={active.widgets}
          onLayout={(placements) => void saveLayout(placements)}
          onRemove={(id) => void removeWidget(id)}
          title={(widget: Widget) => ({
            source: widget.module_id ? (moduleMap.get(widget.module_id)?.label ?? widget.module_id) : t('WORKSPACE'),
            label: labelFor(widget, summaryMap),
          })}
        >
          {(widget) => (
            <WidgetBody
              widget={widget}
              summaries={summaryMap}
              modules={moduleMap}
              actions={catalogue?.actions ?? []}
              activity={activity}
              activityConfigured={activityConfigured}
              activityReadable={activityReadable}
              onOpen={(moduleId, path) => open(moduleId, path)}
              onAction={runAction}
            />
          )}
        </Board>
      )}

      {picking && (
        <WidgetPicker
          modules={catalogue?.modules ?? []}
          summaries={summaries}
          onAdd={(widget) => void addWidget(widget)}
          onClose={() => setPicking(false)}
        />
      )}

      {embed && (
        <Sheet
          className="embed"
          label={embed.label}
          onClose={closeModule}
        >
          <div className="embed__bar mono">
            <span>{embed.label.toUpperCase()}</span>
            <span className="ws__spacer" />
            <button
              className="ws__tab mono"
              onClick={closeModule}
            >
              {t('CLOSE ✕')}
            </button>
          </div>
          <ModuleFrame className="embed__frame" url={embed.url} title={embed.label} />
        </Sheet>
      )}

      {sheet === 'account' && <Account onClose={() => setSheet(null)} onSignInAgain={signOut} />}
      {sheet === 'inbox' && (
        <Inbox
          onOpen={(moduleId, path) => {
            setSheet(null);
            open(moduleId, path);
          }}
          onClose={() => {
            setSheet(null);
            recount();
          }}
        />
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

/**
 * A widget's own label, taken from the module's summary when it is available.
 *
 * The module owns the words. Storing the label at add-time would freeze it, so
 * a module renaming a tile in a new version would leave every board showing the
 * old name — which is the drift the summary contract's stable keys exist to
 * avoid.
 */
function labelFor(widget: Widget, summaries: Map<string, PeerSummary>): string {
  if (widget.kind === 'activity') return t('ACTIVITY');
  if (widget.kind === 'launcher') return t('MODULES');
  if (widget.kind === 'embed') return t('OPEN{#verb}');
  const peer = widget.module_id ? summaries.get(widget.module_id) : undefined;
  if (!peer?.ok) return (widget.widget_key ?? '').toUpperCase();
  const found =
    peer.summary.tiles.find((tile) => tile.key === widget.widget_key) ??
    peer.summary.lists.find((list) => list.key === widget.widget_key);
  return (found?.label ?? widget.widget_key ?? '').toUpperCase();
}
