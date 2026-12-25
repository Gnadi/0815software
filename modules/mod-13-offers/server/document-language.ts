import type { Vars } from '../shared/i18n.js';
import { LANGUAGES, translatorFor } from '../shared/locales/index.js';

/**
 * What a document is written with. `server/language.ts` speaks the company's
 * language of today; a document that is out is drawn again in the one it went
 * out in, which its row keeps. A paper the customer holds must not come back
 * translated because somebody changed DEFAULT_LANGUAGE.
 */
export interface Writer {
  t(text: string, vars?: Vars): string;
  /** 2026-08-30, as the language writes a day. */
  day(iso: string): string;
  /** 2.5 or 2,5 — a quantity, never with thousands separators. */
  number(n: number): string;
}

export async function writerIn(code: string): Promise<Writer> {
  const { t } = await translatorFor(code);
  const format = new Intl.NumberFormat(code, { useGrouping: false, maximumFractionDigits: 3 });
  return {
    t,
    day(iso) {
      const [y, m, d] = iso.slice(0, 10).split('-') as [string, string, string];
      return LANGUAGES[code]!.date.replace('YYYY', y).replace('MM', m).replace('DD', d);
    },
    number: (n) => format.format(n),
  };
}
