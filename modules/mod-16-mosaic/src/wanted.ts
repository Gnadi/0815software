import { useCallback, useEffect, useRef } from 'react';
import { isModulePath } from '../shared/summary';

/**
 * What a tapped notification asks the shell to open — copy-in for MOD-15 and
 * MOD-16.
 *
 * The service worker (src/pwa/sw.js) hands over the module and the module's own
 * address of the record: in this app's address when it has to start it
 * (`/?open=invoice-billing&path=/%23invoice?id=12`), as a message when it is
 * open already. Either may come while nobody is signed in; it waits then, and
 * opens after the sign-in.
 *
 * Neither can lead anywhere but into a module of this stack: the shell joins
 * the path to the address it has for that module, and a path that could leave
 * it (shared/summary.ts: isModulePath) counts as none.
 */
export interface Wanted {
  module: string;
  path: string;
}

export function wantedOf(module: unknown, path: unknown): Wanted | null {
  if (typeof module !== 'string' || module === '') return null;
  return { module, path: isModulePath(path) ? path : '/' };
}

export function wantedIn(search: string): Wanted | null {
  const params = new URLSearchParams(search);
  return wantedOf(params.get('open'), params.get('path'));
}

/** A notification names a module by its slug (`invoice-billing`), a board by its registry id (`mod-04-invoice-billing`). */
export function moduleNamed<M extends { id: string }>(modules: readonly M[], name: string): M | undefined {
  return modules.find((m) => m.id === name || m.id.replace(/^mod-\d+-/, '') === name);
}

/** Calls `open` with what was asked for, as soon as somebody is signed in. */
export function useWanted(signedIn: boolean, open: (wanted: Wanted) => void): void {
  const waiting = useRef<Wanted | null>(null);
  const latest = useRef({ signedIn, open });
  latest.current = { signedIn, open };

  const go = useCallback(() => {
    const wanted = waiting.current;
    if (!wanted || !latest.current.signedIn) return;
    waiting.current = null;
    // Only now: a reload before the sign-in still knows what was asked for.
    if (window.location.search !== '') window.history.replaceState(window.history.state, '', window.location.pathname);
    latest.current.open(wanted);
  }, []);

  useEffect(() => {
    waiting.current = wantedIn(window.location.search);
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'open') return;
      waiting.current = wantedOf(event.data.module, event.data.href) ?? waiting.current;
      go();
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, [go]);

  useEffect(() => {
    if (signedIn) go();
  }, [signedIn, go]);
}
