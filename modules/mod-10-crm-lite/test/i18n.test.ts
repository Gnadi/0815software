import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fill, parts, translator, type Catalog } from '../shared/i18n.js';
import { LANGUAGES, pickLanguage, translatorFor } from '../shared/locales/index.js';
import { check, languagesOf, textsOfModule } from '../scripts/messages.mjs';

/**
 * Copy-in (docs/LANGUAGES.md). Every text a person reads goes through `t()`,
 * and every language listed has all of them: a screen half in one language and
 * half in another is what this keeps from happening, and from the English side
 * nobody would see it.
 */
const texts = textsOfModule();

describe('the texts of this module', () => {
  it('are all shown through t(), so a language can reach them', () => {
    expect(texts.past.map((p) => `${p.file}:${p.line} ${p.text}`)).toEqual([]);
    expect(texts.messages.size).toBeGreaterThan(20);
  });

  it('knows every language that has a catalogue, and no other', () => {
    expect(['en', ...languagesOf()].sort()).toEqual(Object.keys(LANGUAGES).sort());
  });

  it.each(languagesOf())('are all there in "%s", with the same holes and nothing left over', async (language) => {
    const { missing, unused, wrong } = await check(language, undefined, texts);
    // `npm run messages -- --write` adds and removes the keys; the words are yours.
    expect({ missing, unused, wrong }).toEqual({ missing: { messages: [], server: [] }, unused: { messages: [], server: [] }, wrong: [] });
  });

  it('include what the change log calls the routes', () => {
    if (!existsSync(join(import.meta.dirname, '..', 'src/components/ChangeLog.tsx'))) return;
    expect([...texts.messages.keys()].filter((key) => key.endsWith('{#log}')).length).toBeGreaterThan(3);
  });

  it('has the language settled before the app is imported', () => {
    // A `t()` at the top of a file would otherwise run in English for good.
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.tsx'), 'utf8');
    expect(main).not.toMatch(/^import .*'\.\/(App|session)'/m);
    expect(main.indexOf('await startLanguage()')).toBeGreaterThan(0);
    expect(main.indexOf('await startLanguage()')).toBeLessThan(main.indexOf("import('./App')"));
  });
});

describe('a translation', () => {
  const catalog: Catalog = {
    messages: {
      Save: 'Speichern',
      'Page {n} of {total}': 'Seite {n} von {total}',
      'Open{#verb}': 'Öffnen',
      Open: 'Offen',
      '{n} order | {n} orders': { one: '{n} zakázka', few: '{n} zakázky', other: '{n} zakázek' },
      Product: 'Artikel',
    },
    server: { 'No product with barcode or SKU {code}': 'Kein Artikel mit {code}', '{what} not found': '{what} nicht gefunden', '{what} {ref} not found': '{what} {ref} gibt es nicht', 'is required': 'fehlt', '{a} {b}': 'falsch' },
  };
  const cs = translator('cs', [catalog]);

  it('fills the holes, and stays English where there is none', () => {
    expect(cs.t('Page {n} of {total}', { n: 2, total: 9 })).toBe('Seite 2 von 9');
    expect(cs.t('Page {n} of nothing', { n: 2 })).toBe('Page 2 of nothing');
    // Something not there prints as nothing, as React prints it; a hole nobody filled shows.
    expect(cs.t('Page {n} of {total}', { n: null })).toBe('Seite  von {total}');
  });

  it('tells two meanings of one English word apart', () => {
    expect([cs.t('Open'), cs.t('Open{#verb}'), fill('Open{#verb}')]).toEqual(['Offen', 'Öffnen', 'Open']);
  });

  it('counts the way the language counts', () => {
    expect([1, 3, 5].map((n) => cs.tn(n, '{n} order', '{n} orders'))).toEqual(['1 zakázka', '3 zakázky', '5 zakázek']);
    expect([1, 3].map((n) => translator('en', []).tn(n, '{n} order', '{n} orders'))).toEqual(['1 order', '3 orders']);
  });

  it('recognises what the server sent by the pattern it was written with', () => {
    expect(cs.said('No product with barcode or SKU 4711 (.*)')).toBe('Kein Artikel mit 4711 (.*)');
    expect(cs.said('Product not found')).toBe('Artikel nicht gefunden');
    expect(cs.said('Product X-1 not found')).toBe('Artikel X-1 gibt es nicht');
    expect(cs.said('is required')).toBe('fehlt');
    // A day in the sentence as the language writes it; nothing else that looks a little like one.
    const dated = translator('cs', [{ messages: {}, server: { 'Closed on {day}, see {ref}': 'Zavřeno {day}, viz {ref}' } }], 'DD.MM.YYYY');
    expect(dated.said('Closed on 2026-12-24, see 2026-12-24-7')).toBe('Zavřeno 24.12.2026, viz 2026-12-24-7');
    // Nobody's pattern: as it came. A pattern of holes alone would take everything.
    expect(cs.said('something else entirely')).toBe('something else entirely');
  });

  it('does not spend long on a long text', () => {
    const start = performance.now();
    for (let i = 0; i < 200; i++) cs.said(`${'not found '.repeat(5000)}!`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('cuts at the holes for a text with elements in it', () => {
    expect(parts('Read {link} first.{#hint}')).toEqual(['Read ', '{link}', ' first.']);
  });
});

describe('the language of a reader', () => {
  it('is the first they ask for that is spoken here, else English', () => {
    expect(pickLanguage([null, 'xx-YY', 'de-AT', 'en'])).toBe('de');
    expect(pickLanguage(['constructor', '__proto__', undefined])).toBe('en');
  });

  it.each(Object.keys(LANGUAGES))('"%s" loads', async (code) => {
    expect((await translatorFor(code)).language).toBe(code);
    // The names of a language and its way to write a day are complete.
    expect(LANGUAGES[code]!.date.match(/YYYY|MM|DD/g)!.sort()).toEqual(['DD', 'MM', 'YYYY']);
  });
});
