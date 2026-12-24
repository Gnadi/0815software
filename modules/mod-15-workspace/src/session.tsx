import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { forgetAll } from './unsaved';

/**
 * From opening the app to signing out (copy-in).
 *
 * Three things every module got wrong the same way: a server that is still
 * starting, or no network, left "LOADING…" on the screen for good; a session
 * that ended while somebody typed threw the form away with it; and a sign-out
 * that did not reach the server looked like one that did.
 */

const TEXT = {
  en: {
    loading: 'LOADING…',
    offline: 'No connection to the server.',
    failed: (status: number) => `The server answers with an error (${status}). It may still be starting.`,
    retrying: 'Trying again by itself every few seconds.',
    retry: 'TRY AGAIN',
    ended: 'Your session has ended. Sign in to go on — what you entered is still there.',
    stillIn: 'You are still signed in: the server could not be reached. Try again before you hand the device on.',
    broken: 'This screen has stopped working.',
    brokenHint: 'What was saved is safe. If it happens again, tell whoever runs this software what you did last.',
    reload: 'RELOAD',
    home: 'START PAGE',
  },
  de: {
    loading: 'LÄDT…',
    offline: 'Keine Verbindung zum Server.',
    failed: (status: number) => `Der Server antwortet mit einem Fehler (${status}). Vielleicht startet er noch.`,
    retrying: 'Es wird alle paar Sekunden von selbst neu versucht.',
    retry: 'ERNEUT VERSUCHEN',
    ended: 'Die Sitzung ist abgelaufen. Melden Sie sich an, um weiterzuarbeiten – Ihre Eingaben sind noch da.',
    stillIn: 'Sie sind noch angemeldet: Der Server war nicht erreichbar. Versuchen Sie es erneut, bevor Sie das Gerät weitergeben.',
    broken: 'Diese Ansicht funktioniert nicht mehr.',
    brokenHint: 'Gespeichertes ist sicher. Passiert es wieder, sagen Sie Ihrer IT, was Sie zuletzt getan haben.',
    reload: 'NEU LADEN',
    home: 'STARTSEITE',
  },
};

const text = () => TEXT[document.documentElement.lang === 'de' ? 'de' : 'en'];

/**
 * - `starting`   the first answer is not there yet
 * - `failed`     it was an error; asked again on its own
 * - `signed-out` nobody is signed in
 * - `ready`      somebody is
 * - `ended`      their session ended under their hands: the screen stays as it
 *                is, below the sign-in
 */
type Phase = 'starting' | 'failed' | 'signed-out' | 'ready' | 'ended';

const RETRY_MS = 8_000;

const statusOf = (err: unknown): number | undefined => (err as { status?: number } | null)?.status;

/**
 * Sign out, or say that it did not work: only the server can end a session, and
 * on a shared tablet the next person would go on as this one.
 */
export async function signedOut(logout: () => Promise<unknown>): Promise<boolean> {
  try {
    await logout();
  } catch (err) {
    if (statusOf(err) !== 401) {
      window.alert(text().stillIn);
      return false;
    }
  }
  return true;
}

/**
 * `load` fetches what the app needs before it can show anything and says who is
 * signed in; it is asked again after every sign-in.
 */
export function useSession(load: () => Promise<string>, onSignedOut: () => void = () => undefined) {
  const [phase, setPhase] = useState<Phase>('starting');
  const [problem, setProblem] = useState('');
  const latest = useRef({ load, onSignedOut, phase });
  latest.current = { load, onSignedOut, phase };
  const who = useRef<string | null>(null);

  const start = useCallback(async () => {
    try {
      const person = await latest.current.load();
      if (latest.current.phase === 'ended' && who.current !== null && who.current !== person) {
        // Somebody else: nothing of the last person's screen is theirs to see.
        forgetAll();
        window.location.replace(window.location.pathname);
        return;
      }
      who.current = person;
      setPhase('ready');
    } catch (err) {
      const status = statusOf(err);
      const before = latest.current.phase;
      if (status === 401) setPhase(before === 'ready' || before === 'ended' ? 'ended' : 'signed-out');
      else if (before === 'ready' || before === 'ended') console.error(err);
      else {
        setProblem(status === undefined ? text().offline : text().failed(status));
        setPhase('failed');
      }
    }
  }, []);

  useEffect(() => void start(), [start]);

  // Back by itself: the container has started, the phone has a network again.
  useEffect(() => {
    if (phase !== 'failed') return;
    const again = () => void start();
    const timer = window.setInterval(again, RETRY_MS);
    window.addEventListener('online', again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', again);
    };
  }, [phase, start]);

  const onAuthLost = useCallback(() => setPhase((p) => (p === 'ready' || p === 'ended' ? 'ended' : 'signed-out')), []);

  const signOut = useCallback(async (logout: () => Promise<unknown>) => {
    if (!(await signedOut(logout))) return;
    who.current = null;
    forgetAll();
    setPhase('signed-out');
    latest.current.onSignedOut();
  }, []);

  return { phase, problem, running: phase === 'ready' || phase === 'ended', start: () => void start(), onAuthLost, signOut };
}

export type Session = ReturnType<typeof useSession>;

/** What is on the screen while the app is not: waiting, a problem, or `children`, the sign-in. */
export function NotRunning({ session, children }: { session: Session; children: ReactNode }) {
  if (session.phase === 'signed-out') return children;
  if (session.phase !== 'failed') return <div className="boot mono">{text().loading}</div>;
  return (
    <div className="boot mono">
      <div role="alert" style={{ display: 'grid', gap: 12, justifyItems: 'center', padding: 24, textAlign: 'center' }}>
        <span>{session.problem}</span>
        <span>{text().retrying}</span>
        <button className="btn btn--primary" type="button" onClick={session.start}>
          {text().retry}
        </button>
      </div>
    </div>
  );
}

/**
 * The sign-in over the running app, once its session has ended.
 *
 * A native modal dialog, because one of the app's own may be open: the one
 * opened last is the one that can be used, and the form below keeps its text.
 */
export function SignInAgain({ session, children }: { session: Session; children: ReactNode }) {
  return session.phase === 'ended' ? <Overlay>{children}</Overlay> : null;
}

function Overlay({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    if (!dialog.open) dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={text().ended}
      // Opaque: whoever stands before it now need not be who worked here.
      style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, padding: 0, border: 0, overflow: 'auto', background: 'var(--bg, Canvas)', color: 'inherit' }}
      onCancel={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
      onClose={(e) => {
        if (e.target === e.currentTarget && !e.currentTarget.open && e.currentTarget.isConnected) e.currentTarget.showModal();
      }}
    >
      <p className="mono" role="status" style={{ margin: 0, padding: '16px 24px', textAlign: 'center' }}>
        {text().ended}
      </p>
      {children}
    </dialog>
  );
}

/** A screen that throws would otherwise leave a white page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="boot mono">
        <div role="alert" style={{ display: 'grid', gap: 12, justifyItems: 'center', padding: 24, textAlign: 'center' }}>
          <strong>{text().broken}</strong>
          <span>{text().brokenHint}</span>
          <button className="btn btn--primary" type="button" onClick={() => window.location.reload()}>
            {text().reload}
          </button>
          {/* The address may name the very screen that fails. */}
          <button className="btn" type="button" onClick={() => window.location.assign(window.location.pathname)}>
            {text().home}
          </button>
        </div>
      </div>
    );
  }
}
