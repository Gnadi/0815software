import { useCallback, useEffect, useRef, useState } from 'react';
import { mayLeave } from './unsaved';

/**
 * Which screen is open, in the address and the browser's history (copy-in).
 *
 * Without it Back leaves the app — on a phone, where Back is a gesture, in the
 * middle of the work — a reload starts over, and no record can be sent to a
 * colleague or opened in a second tab. The screen stands behind the `#`, so
 * nothing on the server has to know the addresses: `/#invoice?id=12`.
 */

/**
 * Every screen, with the fields its address carries; `?` marks one that may be
 * missing. `null`: a screen with no address, because what it shows is not
 * something to pass on (an answer shown once, a draft).
 */
export type Screens<V extends { name: string }> = Record<V['name'], readonly string[] | null>;

/** A value that would read back as something else is quoted: the text "12" is not the number. */
function write(value: string | number | boolean | null): string {
  return typeof value === 'string' && read(value) !== value ? JSON.stringify(value) : String(value);
}

function read(raw: string): unknown {
  if (/^-?\d{1,15}$/.test(raw)) return Number(raw);
  if (raw === 'null') return null;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

/** `#invoice?id=12`, or null for a screen without an address. */
export function hashOf<V extends { name: string }>(view: V, screens: Screens<V>): string | null {
  const fields = screens[view.name as V['name']];
  if (!fields) return null;
  const params = new URLSearchParams();
  for (const field of fields.map((f) => f.replace('?', ''))) {
    const value = (view as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value === 'object' && value !== null) return null;
    params.set(field, write(value as string | number | boolean | null));
  }
  const query = params.toString();
  return `#${view.name}${query ? `?${query}` : ''}`;
}

/** The screen an address names — null when it names none, or lacks what the screen needs. */
export function viewOf<V extends { name: string }>(hash: string, screens: Screens<V>): V | null {
  const [name = '', query = ''] = hash.replace(/^#/, '').split('?', 2);
  if (!Object.hasOwn(screens, name)) return null;
  const fields = screens[name as V['name']];
  if (!fields) return null;
  const params = new URLSearchParams(query);
  const view: Record<string, unknown> = { name };
  for (const field of fields) {
    const key = field.replace('?', '');
    const raw = params.get(key);
    if (raw !== null) view[key] = read(raw);
    else if (key === field) return null;
  }
  return view as V;
}

/** Asked each time: a start that reads the address reads the one of now. */
function firstOf<V>(start: V | (() => V)): V {
  return typeof start === 'function' ? (start as () => V)() : start;
}

/**
 * The open screen.
 *
 * - `setView` opens one: a button in the page, or a form that is done.
 * - `go` does the same for the menu, which leads away from whatever is being
 *   typed, and asks first.
 * - `restart` goes back to the first screen and forgets the others: signed out.
 *
 * `passing` names the editors: once left they are not in the history, so Back
 * from a saved invoice leads to the list and not to an empty form.
 */
export function useView<V extends { name: string }>(screens: Screens<V>, start: V | (() => V), options: { base?: string; passing?: V['name'][] } = {}) {
  const { base = '/', passing = [] } = options;
  const [view, show] = useState<V>(() => viewOf(window.location.hash, screens) ?? firstOf(start));
  const now = useRef(view);
  // The screens of this visit by history entry, for those without an address.
  const visited = useRef(new Map<number, V>());
  // A reload keeps its place: the entries before it are still there, numbered.
  const entry = useRef((window.history.state as { entry?: number } | null)?.entry ?? 0);
  const fixed = useRef({ screens, base, passing, start }).current;

  const address = useCallback((v: V) => `${fixed.base}${hashOf(v, fixed.screens) ?? ''}`, [fixed]);

  const setView = useCallback(
    (next: V) => {
      const same = JSON.stringify(next) === JSON.stringify(now.current);
      const stay = same || fixed.passing.includes(now.current.name as V['name']);
      if (!stay) entry.current += 1;
      visited.current.set(entry.current, next);
      window.history[stay ? 'replaceState' : 'pushState']({ entry: entry.current }, '', address(next));
      now.current = next;
      show(next);
    },
    [address, fixed],
  );

  useEffect(() => {
    visited.current.set(entry.current, now.current);
    // The address stays as it was opened: a link may carry more than the screen.
    window.history.replaceState({ entry: entry.current }, '');
    const onPopState = (event: PopStateEvent) => {
      if (!mayLeave()) {
        entry.current += 1;
        visited.current.set(entry.current, now.current);
        window.history.pushState({ entry: entry.current }, '', address(now.current));
        return;
      }
      const at = (event.state as { entry?: number } | null)?.entry;
      const next = (at === undefined ? undefined : visited.current.get(at)) ?? viewOf(window.location.hash, fixed.screens) ?? firstOf(fixed.start);
      if (at !== undefined) entry.current = at;
      now.current = next;
      show(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [address, fixed]);

  const go = useCallback(
    (next: V) => {
      if (mayLeave()) setView(next);
    },
    [setView],
  );

  const restart = useCallback(() => {
    visited.current.clear();
    window.history.replaceState({ entry: entry.current }, '', fixed.base);
    now.current = firstOf(fixed.start);
    visited.current.set(entry.current, now.current);
    show(now.current);
  }, [fixed]);

  return { view, setView, go, restart };
}
