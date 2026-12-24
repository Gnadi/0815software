import { useEffect, useRef, type ReactNode } from 'react';

/**
 * What somebody typed and has not saved yet (copy-in).
 *
 * A click beside a dialog, the Back button, another item of the menu, a reload:
 * each of them used to drop a half-written invoice without a word. Dialogs
 * (`Modal`) and editors (`Draft`) note that something was typed in them; what
 * would drop it asks first. Buttons that say so — CANCEL, SAVE — do not ask.
 */

const TEXT = {
  en: 'What you entered here is not saved. Drop it?',
  de: 'Die Eingaben hier sind noch nicht gespeichert. Verwerfen?',
};

const open = new Set<object>();

const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

function note(form: object): void {
  if (open.size === 0) window.addEventListener('beforeunload', beforeUnload);
  open.add(form);
}

function forget(form: object): void {
  // Only while there is something to lose: a page with this listener is not
  // kept by the browser for a quick way back.
  if (open.delete(form) && open.size === 0) window.removeEventListener('beforeunload', beforeUnload);
}

/** Nothing typed, or the person says it may go. */
export function mayLeave(): boolean {
  return open.size === 0 || window.confirm(TEXT[document.documentElement.lang === 'de' ? 'de' : 'en']);
}

/** Before a reload that must not ask: another person has signed in. */
export function forgetAll(): void {
  for (const form of [...open]) forget(form);
}

/** Does typing here count? A search box holds nothing worth asking about. */
export function countsAsInput(target: { type?: string; disabled?: boolean }): boolean {
  return target.type !== 'search';
}

/** One form's memory of having been typed in, for as long as it is on screen. */
export function useUnsaved() {
  const form = useRef({}).current;
  useEffect(() => () => forget(form), [form]);
  return {
    onInput: (event: { target: unknown }) => {
      if (countsAsInput(event.target as { type?: string })) note(form);
    },
    /** Asks only when something was typed in this form. */
    mayDrop: () => !open.has(form) || mayLeave(),
  };
}

/** Around an editor that fills the screen. */
export function Draft({ children }: { children: ReactNode }) {
  const { onInput } = useUnsaved();
  return (
    <div style={{ display: 'contents' }} onInput={onInput}>
      {children}
    </div>
  );
}
