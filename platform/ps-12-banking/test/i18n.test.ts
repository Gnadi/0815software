import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { languageFromEnv, readerOf, speakAtHome } from '../server/language.js';
import type { Catalog, Translation } from '../shared/i18n.js';
import { LANGUAGES } from '../shared/locales/index.js';

/**
 * The same file in every service that writes to people (docs/LANGUAGES.md):
 * every text in `t()`, `tn()` and `msg()` is translated in every language, and
 * the catalogue holds nothing else. A mail half in one language and half in
 * another is what this keeps from happening; from the English side nobody sees it.
 */
const root = join(import.meta.dirname, '..');
const TEXT = String.raw`'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"`;
const literal = (source: string): string => source.slice(1, -1).replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));

function textsOf(dir: string) {
  const messages = new Set<string>();
  const server = new Set<string>();
  const unclear: string[] = [];
  for (const name of readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && f !== 'language.ts')) {
    const source = readFileSync(join(dir, name), 'utf8').replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, '');
    if (!/from '[./]+(language|shared\/i18n)\.js'/.test(source)) continue;
    // A text put together elsewhere has no key: write it out here, or mark it msg() there and show it with said().
    for (const m of source.matchAll(/(?<![\w$])(t|tn|msg)\(/g)) {
      const rest = source.slice(m.index + m[0].length);
      const one = new RegExp(`^\\s*(${TEXT})`).exec(rest);
      const two = new RegExp(`^[^,'"]+,\\s*(${TEXT}),\\s*(${TEXT})`).exec(rest);
      if (m[1] === 'tn' && two) messages.add(`${literal(two[1]!)} | ${literal(two[2]!)}`);
      else if (m[1] !== 'tn' && one) (m[1] === 't' ? messages : server).add(literal(one[1]!));
      else unclear.push(`${name}: ${m[0]}${rest.slice(0, 60)}`);
    }
  }
  return { messages, server, unclear };
}

const texts = textsOf(join(root, 'server'));
const holes = (text: string): string => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(' ');
const catalogOf = async (language: string): Promise<Catalog> => ((await import(`../shared/locales/${language}.ts`)) as { default: Catalog }).default;

afterEach(() => speakAtHome('en'));

describe('the texts this service writes to people', () => {
  it('are written out where they are translated', () => {
    expect(texts.unclear).toEqual([]);
    expect(texts.messages.size + texts.server.size).toBeGreaterThan(0);
  });

  it('knows every language that has a catalogue, and no other', () => {
    const catalogs = readdirSync(join(root, 'shared', 'locales')).filter((f) => f !== 'index.ts').map((f) => f.replace(/\.ts$/, ''));
    expect(['en', ...catalogs].sort()).toEqual(Object.keys(LANGUAGES).sort());
  });

  it.each(Object.keys(LANGUAGES).filter((l) => l !== 'en'))('are all there in "%s", with the same holes and nothing left over', async (language) => {
    const catalog = await catalogOf(language);
    for (const section of ['messages', 'server'] as const) {
      expect(Object.keys(catalog[section]).sort()).toEqual([...texts[section]].sort());
      for (const [key, value] of Object.entries<Translation>(catalog[section])) {
        const counted = section === 'messages' && key.includes(' | ');
        expect(typeof value === 'object', key).toBe(counted);
        for (const form of typeof value === 'string' ? [value] : Object.values(value)) {
          expect(form, key).not.toBe('');
          // "one" may drop the number.
          if (!counted || holes(form) !== '') expect(holes(form), key).toBe(holes(key));
        }
      }
    }
  });
});

describe('the language of the company', () => {
  it('is English unless DEFAULT_LANGUAGE names one, and a wrong name stops the start', () => {
    expect(languageFromEnv({})).toBe('en');
    expect(languageFromEnv({ DEFAULT_LANGUAGE: ' ' })).toBe('en');
    expect(languageFromEnv({ DEFAULT_LANGUAGE: 'de' })).toBe('de');
    for (const wrong of ['deutsch', 'DE', 'constructor']) expect(() => languageFromEnv({ DEFAULT_LANGUAGE: wrong })).toThrow(/DEFAULT_LANGUAGE must be one of en, de/);
  });

  it('is settled before the service serves anything', () => {
    const index = readFileSync(join(root, 'server', 'index.ts'), 'utf8');
    expect(index.indexOf('await speakAtHome(languageFromEnv());')).toBeGreaterThan(0);
    expect(index.indexOf('await speakAtHome(languageFromEnv());')).toBeLessThan(index.indexOf('createApp({'));
  });
});

describe('the language of a page', () => {
  const app = express();
  app.get('/', (req, res, next) => void readerOf(req).then((reader) => void res.json(reader.language), next));
  const opened = async (languages?: string) => (await (languages === undefined ? request(app).get('/') : request(app).get('/').set('Accept-Language', languages))).body as string;

  it('is the browser’s, else the company’s', async () => {
    expect(await opened('de-AT,de;q=0.9,en;q=0.8')).toBe('de');
    expect([await opened(), await opened('*'), await opened('fr-CH, fr;q=0.9')]).toEqual(['en', 'en', 'en']);
    await speakAtHome('de');
    expect([await opened(), await opened('*'), await opened('fr-CH, fr;q=0.9')]).toEqual(['de', 'de', 'de']);
    expect(await opened('en-GB,en;q=0.9,de;q=0.8')).toBe('en');
  });
});
