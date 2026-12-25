import type { Translator } from './i18n.js';

/**
 * The title a claim gets when nobody typed one: its days. It is stored, so it
 * is one form whatever the language (docs/LANGUAGES.md) — and shown, on a
 * screen and in a mail, in the language of whoever reads it.
 */
export function defaultClaimTitle(first: string, last: string): string {
  return first === last ? `Expenses ${first}` : `Expenses ${first} – ${last}`;
}

const DEFAULT_TITLE = /^Expenses (\d{4}-\d\d-\d\d)(?: – (\d{4}-\d\d-\d\d))?$/;

/** The title as the reader sees it; one that a person typed stays as typed. */
export function claimTitle(title: string, t: Translator['t'], day: (iso: string) => string): string {
  const [, first, last] = DEFAULT_TITLE.exec(title) ?? [];
  if (first === undefined) return title;
  return last === undefined ? t('Expenses {date}', { date: day(first) }) : t('Expenses {from} – {to}', { from: day(first), to: day(last) });
}
