import type { Vars } from '../shared/i18n.js';
import { LANGUAGES, translatorFor } from '../shared/locales/index.js';

/**
 * What a document is written with. `server/language.ts` speaks the company's
 * language of today; an invoice is written in the one it was issued in, which
 * its row keeps (server/db.ts): a format first fetched next year, a credit note
 * and the cancellation then match the invoice the customer holds, whatever
 * DEFAULT_LANGUAGE says by that time.
 */
export interface Writer {
  t(text: string, vars?: Vars): string;
  tn(n: number, one: string, other: string, vars?: Vars): string;
  /** A text marked with `msg()` where it is written: the name of a unit. */
  said(text: string): string;
  /** 2026-08-30, as the language writes a day. */
  day(iso: string): string;
}

async function writer(code: string): Promise<Writer> {
  const { t, tn, said } = await translatorFor(code);
  return {
    t,
    tn,
    said,
    day(iso) {
      const [y, m, d] = iso.slice(0, 10).split('-') as [string, string, string];
      return LANGUAGES[code]!.date.replace('YYYY', y).replace('MM', m).replace('DD', d);
    },
  };
}

// Loaded with the server: a document is drawn inside the transaction that
// stores it, and that cannot wait for a catalogue.
const writers = new Map(await Promise.all(Object.keys(LANGUAGES).map(async (code) => [code, await writer(code)] as const)));

/** English for a language that is not spoken here any more: the document has to be drawn. */
export const writerIn = (code: string): Writer => writers.get(code) ?? writers.get('en')!;
