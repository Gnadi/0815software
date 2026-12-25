import { translator, type Catalog, type Translator } from '../i18n.js';

/**
 * The languages this software speaks (copy-in). A further one is a line here
 * and its two catalogues: `node scripts/new-language.mjs <code>` writes them,
 * docs/LANGUAGES.md says how to go on.
 */
export interface Language {
  /** In the language itself: who looks for it reads no other. */
  name: string;
  /** How a day is written: YYYY, MM and DD, filled in. */
  date: string;
  /** The catalogue of the files every module shares, and the module's own. */
  load: () => Promise<{ default: Catalog }[]>;
}

export const LANGUAGES: Record<string, Language> = {
  en: { name: 'English', date: 'YYYY-MM-DD', load: async () => [] },
  de: { name: 'Deutsch', date: 'DD.MM.YYYY', load: () => Promise.all([import('./de.common.js'), import('./de.js')]) },
};

/** The first of `wanted` that is spoken here ("de-AT" is served by "de"), else English. */
export function pickLanguage(wanted: readonly (string | null | undefined)[]): string {
  for (const tag of wanted) {
    const code = tag?.toLowerCase().split(/[-_]/)[0] ?? '';
    if (Object.hasOwn(LANGUAGES, code)) return code;
  }
  return 'en';
}

const loaded = new Map<string, Promise<Translator>>();

export function translatorFor(code: string): Promise<Translator> {
  let one = loaded.get(code);
  if (!one) {
    one = LANGUAGES[code]!.load().then((catalogs) => translator(code, catalogs.map((c) => c.default), LANGUAGES[code]!.date));
    // A catalogue that did not arrive is asked for again, not remembered as missing.
    one.catch(() => loaded.delete(code));
    loaded.set(code, one);
  }
  return one;
}
