/**
 * Texts in the reader's language (copy-in, docs/LANGUAGES.md).
 *
 * The English text in the code is the key: `t('Save')`. A language is a
 * catalogue beside it (`shared/locales/`), and a text without a translation
 * stays English instead of vanishing. Nothing here knows a language by name, so
 * a further one is a catalogue and a line in `locales/index.ts`, no code.
 *
 * Used by the screens (`src/i18n.tsx`) and by the server where it writes to a
 * person: summaries, inbox entries, notifications.
 */

export type Vars = Record<string, string | number | null | undefined>;

/** A translation; for a counted text one per plural form the language has (`Intl.PluralRules`). */
export type Translation = string | ({ other: string } & Partial<Record<Intl.LDMLPluralRule, string>>);

export interface Catalog {
  /** Texts of the screens, by their English. */
  messages: Record<string, Translation>;
  /**
   * Texts the server sends: errors, summaries, inbox titles. They arrive filled
   * in — "No product with barcode or SKU 4711" — and are recognised by the
   * pattern they were written with.
   */
  server: Record<string, string>;
}

/** Marks a text for the catalogue where it is written but not shown there. */
export const msg = (text: string): string => text;

/** `Open{#verb}`: which "Open" is meant, for the translator only. */
const CONTEXT = /\{#[^}]*\}/g;
const HOLE = /\{(\w+)\}/g;

export function fill(text: string, vars: Vars = {}): string {
  return text.replace(CONTEXT, '').replace(HOLE, (hole, name: string) => (name in vars ? String(vars[name] ?? '') : hole));
}

/** Cuts a text at its holes: ["Page ", "{n}", " of ", "{total}"]. */
export const parts = (text: string): string[] => text.replace(CONTEXT, '').split(/(\{\w+\})/).filter((p) => p !== '');

/** Longer than any sentence the server writes: matching costs more with length. */
const MAX_SAID = 600;

interface Pattern {
  names: string[];
  re: RegExp;
  translation: string;
  weight: number;
}

function patternsOf(server: Record<string, string>): Pattern[] {
  const patterns: Pattern[] = [];
  for (const [key, translation] of Object.entries(server)) {
    const pieces = parts(key);
    const literal = pieces.filter((p) => !p.startsWith('{')).join('');
    // "{a} {b}" would match anything.
    if (pieces.length === 1 && literal !== '') continue;
    if (!/[A-Za-z]{2}/.test(literal)) continue;
    patterns.push({
      names: pieces.filter((p) => p.startsWith('{')).map((p) => p.slice(1, -1)),
      re: new RegExp(`^${pieces.map((p) => (p.startsWith('{') ? '([^]*?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`),
      translation,
      weight: literal.length,
    });
  }
  // The most specific first: "{what} {ref} not found" before "{what} not found".
  return patterns.sort((a, b) => b.weight - a.weight);
}

export interface Translator {
  /** As in `lang="de"`. */
  language: string;
  t(text: string, vars?: Vars): string;
  /** A counted text: `tn(3, '{n} order', '{n} orders')`. */
  tn(n: number, one: string, other: string, vars?: Vars): string;
  /** What the server sent. */
  said(text: string): string;
}

/** A day in a sentence as the server writes it. */
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function translator(language: string, catalogs: Catalog[], date = 'YYYY-MM-DD'): Translator {
  const messages = new Map<string, Translation>(catalogs.flatMap((c) => Object.entries(c.messages)));
  const server = new Map<string, string>(catalogs.flatMap((c) => Object.entries(c.server)));
  const plural = new Intl.PluralRules(language);
  let patterns: Pattern[] | null = null;

  const exact = (text: string): string | undefined => {
    const found = server.get(text) ?? messages.get(text);
    return typeof found === 'string' ? found : undefined;
  };

  const value = (text: string): string => exact(text) ?? text.replace(ISO_DAY, (_, y: string, m: string, d: string) => date.replace('YYYY', y).replace('MM', m).replace('DD', d));

  return {
    language,
    t(text, vars) {
      const found = messages.get(text);
      return fill(typeof found === 'string' ? found : text, vars);
    },
    tn(n, one, other, vars) {
      const found = messages.get(`${one} | ${other}`);
      const all = { n, ...vars };
      if (found === undefined) return fill(n === 1 ? one : other, all);
      return fill(typeof found === 'string' ? found : (found[plural.select(n)] ?? found.other), all);
    },
    said(text) {
      const known = exact(text);
      if (known !== undefined) return known;
      if (server.size === 0 || text.length > MAX_SAID) return text;
      patterns ??= patternsOf(Object.fromEntries(server));
      for (const p of patterns) {
        const match = p.re.exec(text);
        if (match) return fill(p.translation, Object.fromEntries(p.names.map((name, i) => [name, value(match[i + 1]!)])));
      }
      return text;
    },
  };
}
