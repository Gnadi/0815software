import { translator, type Catalog, type Translator } from '../i18n.js';

/**
 * The languages this service writes to people in (the same file in every
 * service that does, docs/LANGUAGES.md). A further one is a line here and a
 * catalogue: `node scripts/new-language.mjs <code>` writes both.
 */
export interface Language {
  /** In the language itself. */
  name: string;
  /** How a day is written: YYYY, MM and DD, filled in. */
  date: string;
  load: () => Promise<{ default: Catalog }[]>;
}

export const LANGUAGES: Record<string, Language> = {
  en: { name: 'English', date: 'YYYY-MM-DD', load: async () => [] },
  de: { name: 'Deutsch', date: 'DD.MM.YYYY', load: () => Promise.all([import('./de.js')]) },
};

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
