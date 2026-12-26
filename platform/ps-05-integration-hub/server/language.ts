import type { Request } from 'express';
import { translator, type Translator, type Vars } from '../shared/i18n.js';
import { LANGUAGES, translatorFor } from '../shared/locales/index.js';

/**
 * What this service writes to a PERSON — a notification, a mail, a document,
 * a page (the same file in every service that does, docs/LANGUAGES.md).
 *
 * Nobody can ask the reader of a mail, so it is in the language of the
 * company, `DEFAULT_LANGUAGE`; a page opened in a browser follows the browser
 * first (`readerOf`). The English text is the key of `shared/locales/`, and
 * `test/i18n.test.ts` fails while one is not translated. What programs read —
 * errors, histories, metrics — stays English, whatever the setting.
 */
let house: Translator = translator('en', []);

/** The setting, checked: a language nobody wrote would turn every mail English without a word. */
export function languageFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const code = env.DEFAULT_LANGUAGE?.trim() || 'en';
  if (!Object.hasOwn(LANGUAGES, code)) throw new Error(`DEFAULT_LANGUAGE must be one of ${Object.keys(LANGUAGES).join(', ')}, not "${code}"`);
  return code;
}

/** Call before the app is built (`index.ts`): `await speakAtHome(languageFromEnv())`. */
export async function speakAtHome(code: string): Promise<void> {
  house = await translatorFor(code);
}

/** "en", "de" … of the company. */
export const houseLanguage = (): string => house.language;

/** Written out where it stands: `t('Open {name}', { name })`. */
export const t = (text: string, vars?: Vars): string => house.t(text, vars);
export const tn = (n: number, one: string, other: string, vars?: Vars): string => house.tn(n, one, other, vars);

/** A text written in English elsewhere, where it is marked `msg('…')`. */
export const said = (text: string): string => house.said(text);

/** 2026-08-30, as the company writes a day. */
export const day = (iso: string): string => {
  const [y, m, d] = iso.slice(0, 10).split('-') as [string, string, string];
  return LANGUAGES[house.language]!.date.replace('YYYY', y).replace('MM', m).replace('DD', d);
};

/** The language of whoever opens a page here: the browser's, else the company's. */
export function readerOf(req: Request): Promise<Translator> {
  // The company's first: it wins for a browser that says nothing, or "*".
  const spoken = [house.language, ...Object.keys(LANGUAGES).filter((code) => code !== house.language)];
  return translatorFor(req.acceptsLanguages(spoken) || house.language);
}
