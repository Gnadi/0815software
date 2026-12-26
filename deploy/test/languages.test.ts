/**
 * The languages across all modules (docs/LANGUAGES.md). Each module's own
 * `test/i18n.test.ts` holds its texts to be translated; what only shows from
 * all of them together is here: the shared catalogue, and one word for one
 * thing.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { modules } from '../../modules/registry.mjs';
import { newLanguage } from '../../scripts/new-language.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const REFERENCE = 'mod-03-inventory-management';
const ids: string[] = modules.map((m: any) => m.id);
const { textsOfModule, languagesOf } = await import(join(root, 'modules', REFERENCE, 'scripts', 'messages.mjs'));
const languages: string[] = languagesOf();
const catalog = async (id: string, file: string) => (await import(join(root, 'modules', id, 'shared', 'locales', `${file}.ts`))).default as { messages: Record<string, unknown>; server: Record<string, string> };
const texts = new Map(ids.map((id) => [id, textsOfModule(join(root, 'modules', id))]));

describe('every module', () => {
  it.each(ids)('%s settles the language of the company before it serves anything', (id) => {
    const index = readFileSync(join(root, 'modules', id, 'server', 'index.ts'), 'utf8');
    expect(index).toContain('await speakAtHome(languageFromEnv());');
    expect(index.indexOf('await speakAtHome')).toBeLessThan(index.indexOf('.listen('));
    expect(readFileSync(join(root, 'modules', id, '.env.example'), 'utf8')).toMatch(/^# DEFAULT_LANGUAGE=/m);
  });

  it.each(ids)('%s lets its reader choose, signed in or not', (id) => {
    // The shop has two apps in one: the buyers' and the staff's.
    const apps = id === 'mod-07-storefront' ? ['src/components/ShopApp.tsx', 'src/components/AdminApp.tsx'] : ['src/App.tsx'];
    const sources = [...apps, 'src/components/Login.tsx'].map((f) => readFileSync(join(root, 'modules', id, f), 'utf8'));
    for (const source of sources) expect(source).toContain('<LanguagePicker');
  });
});

describe('a translated text is shown, never sent', () => {
  // `<option value={t('daily')}>` works in English and sends "täglich" in German.
  it.each(ids)('%s compares, stores and sends its own words', (id) => {
    const src = join(root, 'modules', id, 'src');
    const wrong = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) => (readFileSync(join(src, f), 'utf8').match(/\bvalue=\{tn?\(.*|[!=]==? tn?\(.*|\bcase tn?\(.*/g) ?? []).map((hit) => `${f}: ${hit}`));
    expect(wrong).toEqual([]);
  });
});

describe.each(languages)('the catalogues in "%s"', (language) => {
  it('share nothing that no module says any more', async () => {
    const common = await catalog(REFERENCE, `${language}.common`);
    for (const section of ['messages', 'server'] as const) {
      const used = new Set([...texts.values()].flatMap((t) => [...t[section].keys()]));
      expect(Object.keys(common[section]).filter((k) => !used.has(k))).toEqual([]);
    }
  });

  it('call one thing by one name, in every module', async () => {
    // Two meanings of one English word are told apart in the text: 'Open{#verb}'.
    for (const section of ['messages', 'server'] as const) {
      const seen = new Map<string, Map<string, string[]>>();
      for (const id of ids) {
        for (const [key, value] of Object.entries((await catalog(id, language))[section])) {
          const said = JSON.stringify(value);
          const one = seen.get(key) ?? seen.set(key, new Map()).get(key)!;
          one.set(said, [...(one.get(said) ?? []), id]);
        }
      }
      expect([...seen].filter(([, words]) => words.size > 1).map(([key, words]) => ({ key, words: Object.fromEntries(words) }))).toEqual([]);
    }
  });
});

describe('German', () => {
  it('addresses its reader formally', async () => {
    const informal = /\b([Dd]u|[Dd]ich|[Dd]ir|[Dd]ein|[Dd]eine[mnrs]?)\b/;
    for (const id of ids) {
      for (const file of ['de', 'de.common']) {
        const { messages, server } = await catalog(id, file);
        const all = [...Object.entries(messages), ...Object.entries(server)].map(([k, v]) => `${k} = ${typeof v === 'string' ? v : Object.values(v as object).join(' / ')}`);
        expect(all.filter((s) => informal.test(s.split(' = ').slice(1).join(' = ')))).toEqual([]);
      }
    }
  });
});

describe('scripts/new-language.mjs', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'new-language-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const two = [REFERENCE, ids.find((id) => id !== REFERENCE)!];
  for (const id of two) {
    for (const part of ['shared', 'scripts/messages.mjs']) cpSync(join(root, 'modules', id, part), join(scratch, 'modules', id, part), { recursive: true });
  }
  cpSync(join(root, 'platform/ps-03-notification-hub/shared'), join(scratch, 'platform/ps-03-notification-hub/shared'), { recursive: true });
  cpSync(join(root, 'modules/registry.json'), join(scratch, 'modules/registry.json'));
  mkdirSync(join(scratch, 'scripts'));
  cpSync(join(root, 'scripts/module-template/shared'), join(scratch, 'scripts/module-template/shared'), { recursive: true });
  cpSync(join(root, 'scripts', 'new-module.mjs'), join(scratch, 'scripts', 'new-module.mjs'));
  // The scripts read the screens with Vite's parser. This package has it; a module's own node_modules is not here in CI.
  symlinkSync(join(root, 'deploy', 'node_modules'), join(scratch, 'node_modules'));

  it('refuses a language nobody can count in, and one without a name and a date', async () => {
    await expect(newLanguage({ code: 'en' } as never, scratch)).rejects.toThrow(/ISO 639/);
    await expect(newLanguage({ code: 'cs' } as never, scratch)).rejects.toThrow(/--name/);
    await expect(newLanguage({ code: 'cs', name: 'Čeština', date: 'DD.MM.' } as never, scratch)).rejects.toThrow(/--date/);
  });

  it('writes a catalogue with every text and every plural form, and lists the language', async () => {
    const { modules: n, services, texts: count } = await newLanguage({ code: 'cs', name: 'Čeština', date: 'DD.MM.YYYY' }, scratch);
    expect([n, services]).toEqual([2, 1]);
    expect(count).toBeGreaterThan(500);
    for (const id of two) {
      const at = (f: string) => join(scratch, 'modules', id, 'shared', 'locales', f);
      const de = (await import(at('de.ts'))).default;
      const cs = (await import(at('cs.ts'))).default;
      expect(Object.keys(cs.messages)).toEqual(Object.keys(de.messages).sort((a, b) => (a < b ? -1 : 1)));
      const plural = Object.entries(cs.messages).find(([k]) => k.includes(' | '));
      if (plural) expect(plural[1]).toEqual({ one: '', few: '', many: '', other: '' });
      const { LANGUAGES } = await import(at('index.ts'));
      expect(Object.keys(LANGUAGES)).toEqual(['en', 'de', 'cs']);
      expect((await LANGUAGES.cs.load()).length).toBe(2);
    }
    const service = (f: string) => join(scratch, 'platform/ps-03-notification-hub/shared/locales', f);
    const [de, cs] = [(await import(service('de.ts'))).default, (await import(service('cs.ts'))).default];
    for (const section of ['messages', 'server'] as const) expect(Object.keys(cs[section]).sort()).toEqual(Object.keys(de[section]).sort());
    expect((await (await import(service('index.ts'))).LANGUAGES.cs.load()).length).toBe(1);
    expect(readFileSync(join(scratch, 'scripts/module-template/shared/locales/cs.ts'), 'utf8')).toContain("'Items': ''");
    const before = JSON.parse(readFileSync(join(root, 'modules/registry.json'), 'utf8'));
    expect(JSON.parse(readFileSync(join(scratch, 'modules/registry.json'), 'utf8'))).toEqual({ ...before, languages: [...before.languages, { code: 'cs', name: 'Čeština' }] });
    expect(readFileSync(join(scratch, 'scripts', 'new-module.mjs'), 'utf8').match(/'shared\/locales\/cs\.common\.ts'/g)).toHaveLength(2);
  });

  it('keeps what is translated when it runs again', async () => {
    const file = join(scratch, 'modules', REFERENCE, 'shared', 'locales', 'cs.common.ts');
    const { writeCatalog } = await import(join(scratch, 'modules', REFERENCE, 'scripts', 'messages.mjs'));
    const cs = structuredClone((await import(`${file}?again`)).default);
    cs.messages.ACCOUNT = 'ÚČET';
    writeCatalog(file, 'cs', cs, 'x');
    await newLanguage({ code: 'cs' } as never, scratch);
    for (const id of two) expect(readFileSync(join(scratch, 'modules', id, 'shared', 'locales', 'cs.common.ts'), 'utf8')).toContain("'ACCOUNT': 'ÚČET'");
  });
});
