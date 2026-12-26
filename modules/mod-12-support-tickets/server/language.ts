import type { RequestHandler } from 'express';
import { translator, type Translator, type Vars } from '../shared/i18n.js';
import { LANGUAGES, pickLanguage, translatorFor } from '../shared/locales/index.js';

/**
 * The server's side of `shared/i18n.ts` (copy-in, docs/LANGUAGES.md).
 *
 * An answer to a screen stays English: the screen knows its reader's language
 * and recognises the text (`said`). Two things reach a person past it:
 *
 *  - what a SHELL shows of this module (`/api/summary`, `/api/inbox`): it has
 *    no catalogue of this module's texts, so it asks with `?lang=`;
 *  - what leaves the house — a notification, a mail, a document: nobody can
 *    ask its reader, so it is in the language of the company, `DEFAULT_LANGUAGE`.
 *
 * What is stored (history, audit, change log) and what programs read (CSV
 * headers, e-invoices, AI tools) stays as it is, whatever the language.
 */
let house: Translator = translator('en', []);

/** The setting, checked: a language nobody wrote would turn every document English without a word. */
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

/** A text for a document or a mail. */
export const t = (text: string, vars?: Vars): string => house.t(text, vars);
export const tn = (n: number, one: string, other: string, vars?: Vars): string => house.tn(n, one, other, vars);

/** A text written in English elsewhere: a notification's title. */
export const said = (text: string): string => house.said(text);

/** 2026-08-30, as the company writes a day. */
export const day = (iso: string): string => {
  const [y, m, d] = iso.slice(0, 10).split('-') as [string, string, string];
  return LANGUAGES[house.language]!.date.replace('YYYY', y).replace('MM', m).replace('DD', d);
};

/** What a shell shows of a summary or an inbox entry; the rest is keys, addresses and figures. */
const SHOWN = new Set(['title', 'subtitle', 'label', 'unit', 'badge', 'detail']);

function inLanguage(value: unknown, say: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map((v) => inLanguage(v, say));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' ? (SHOWN.has(k) ? say(v) : v) : inLanguage(v, say)]));
}

/** `?lang=de` on what a shell asks for: mounted in front of `/api/summary` and `/api/inbox`. */
export const inReadersLanguage: RequestHandler = (req, res, next) => {
  const code = pickLanguage([typeof req.query.lang === 'string' ? req.query.lang : null]);
  if (code === 'en') {
    next();
    return;
  }
  translatorFor(code).then(({ said: say }) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => json(res.statusCode < 300 ? inLanguage(body, say) : body);
    next();
  }, next);
};
