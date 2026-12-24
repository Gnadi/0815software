import { Fragment, type ReactNode } from 'react';
import { parts, translator, type Translator, type Vars } from '../shared/i18n';
import { LANGUAGES, pickLanguage, translatorFor } from '../shared/locales';

/**
 * The screens' side of `shared/i18n.ts` (copy-in): which language, and the
 * functions that show a text in it.
 *
 * The language is settled before the app is imported (`src/main.tsx`) and
 * another one is a reload. So `t()` may stand anywhere, also in a table at the
 * top of a file, and nothing has to be told that the language changed.
 */

const KEY = 'language';
let current: Translator = translator('en', []);

/** A browser that keeps nothing for this page (an embedded one may not) still shows it. */
function kept(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function keep(code: string): void {
  try {
    window.localStorage.setItem(KEY, code);
  } catch {
    /* asked again next time */
  }
}

/** `?lang=de`, which a shell or an embedding site adds; it is taken out of the address again. */
function fromAddress(): string | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('lang');
  if (code === null) return null;
  url.searchParams.delete('lang');
  window.history.replaceState(window.history.state, '', url);
  if (Object.hasOwn(LANGUAGES, code)) keep(code);
  return code;
}

/** Call before the app is imported. English, if the catalogue does not arrive. */
export async function startLanguage(): Promise<void> {
  const code = pickLanguage([fromAddress(), kept(), ...navigator.languages]);
  try {
    current = await translatorFor(code);
  } catch (err) {
    console.error(err);
  }
  document.documentElement.lang = current.language;
}

/** Shows everything in another language: a reload, see above. */
export function switchLanguage(code: string): void {
  keep(code);
  window.location.reload();
}

/** "en", "de" … */
export const language = (): string => current.language;

/** A text of the screen: `t('Page {n}', { n })`. */
export const t = (text: string, vars?: Vars): string => current.t(text, vars);

/** A counted one: `tn(rows.length, '{n} order', '{n} orders')`. */
export const tn = (n: number, one: string, other: string, vars?: Vars): string => current.tn(n, one, other, vars);

/** A text the server sent. */
export const said = (text: string): string => current.said(text);

/** A text with elements in it: `tx('Read {link} first.', { link: <a …>…</a> })`. */
export function tx(text: string, elements: Record<string, ReactNode>): ReactNode {
  return parts(current.t(text)).map((part, i) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    return <Fragment key={i}>{name !== undefined && name in elements ? elements[name] : part}</Fragment>;
  });
}

/** Not a text to translate: a product name, a code, an example. */
export const verbatim = (text: string): string => text;
