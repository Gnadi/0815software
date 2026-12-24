#!/usr/bin/env node
/**
 * A further language for every module (docs/LANGUAGES.md).
 *
 *   node scripts/new-language.mjs fr --name Français --date DD/MM/YYYY
 *
 * writes `shared/locales/fr.common.ts` (once, copied to every module) and
 * `shared/locales/fr.ts` per module, with every text there is and empty
 * translations, and enters the language in `shared/locales/index.ts`. What is
 * empty shows in English, and `npm run messages` in a module lists it; its
 * suite stays red until nothing is left, so a language ships whole.
 *
 * Run it again after texts were added: what is translated stays.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REFERENCE = 'mod-03-inventory-management';

/** 'en' is the texts themselves, 'de' the catalogue that is always complete: its keys are what to translate. */
export async function newLanguage({ code, name, date }, root = ROOT) {
  if (!/^[a-z]{2,3}$/.test(code ?? '') || code === 'en') throw new Error('the language is an ISO 639 code: fr, it, cs …');
  if (Intl.PluralRules.supportedLocalesOf(code).length === 0) throw new Error(`Node knows no language "${code}"`);
  const modules = readdirSync(join(root, 'modules')).filter((d) => /^mod-\d\d-/.test(d) && existsSync(join(root, 'modules', d, 'shared', 'locales', 'index.ts'))).sort();
  const locales = (id) => join(root, 'modules', id, 'shared', 'locales');
  const { writeCatalog } = await import(pathToFileURL(join(root, 'modules', REFERENCE, 'scripts', 'messages.mjs')).href);
  const read = async (file) => (existsSync(file) ? (await import(pathToFileURL(file).href)).default : { messages: {}, server: {} });
  const forms = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
  const known = existsSync(join(locales(REFERENCE), `${code}.common.ts`));
  if (!known && (!name || !/^(?=.*YYYY)(?=.*MM)(?=.*DD)[YMD./\- ]+$/.test(date ?? ''))) throw new Error('a new language needs --name "Français" (in itself) and --date DD/MM/YYYY');

  const empty = (from, had) =>
    Object.fromEntries(
      ['messages', 'server'].map((section) => [
        section,
        Object.fromEntries(Object.entries(from[section]).map(([key, v]) => [key, had[section][key] ?? (typeof v === 'string' ? '' : Object.fromEntries(forms.map((f) => [f, ''])))])),
      ]),
    );

  let texts = 0;
  const count = (c) => (texts += Object.keys(c.messages).length + Object.keys(c.server).length);
  const common = empty(await read(join(locales(REFERENCE), 'de.common.ts')), await read(join(locales(REFERENCE), `${code}.common.ts`)));
  count(common);
  for (const id of modules) {
    writeCatalog(join(locales(id), `${code}.common.ts`), code, common, 'What every module shares, and says in the same words');
    const own = empty(await read(join(locales(id), 'de.ts')), await read(join(locales(id), `${code}.ts`)));
    writeCatalog(join(locales(id), `${code}.ts`), code, own, "The module's own texts");
    count(own);
    if (known) continue;
    const index = join(locales(id), 'index.ts');
    const line = `  ${code}: { name: ${JSON.stringify(name).replace(/^"|"$/g, "'")}, date: '${date}', load: () => Promise.all([import('./${code}.common.js'), import('./${code}.js')]) },\n`;
    const text = readFileSync(index, 'utf8');
    const at = text.indexOf('\n};\n', text.indexOf('export const LANGUAGES'));
    writeFileSync(index, `${text.slice(0, at + 1)}${line}${text.slice(at + 1)}`);
  }
  // A new module starts with it, and every copy is held to the reference's.
  const generator = join(root, 'scripts', 'new-module.mjs');
  const text = readFileSync(generator, 'utf8');
  if (!text.includes(`'shared/locales/${code}.common.ts'`)) writeFileSync(generator, text.replaceAll("  'shared/locales/de.common.ts',\n", `  'shared/locales/de.common.ts',\n  'shared/locales/${code}.common.ts',\n`));
  return { modules: modules.length, texts };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, date: { type: 'string' } } });
  try {
    const done = await newLanguage({ code: positionals[0], ...values });
    console.log(`${done.texts} texts in ${done.modules} modules (docs/LANGUAGES.md). In a module, "npm run messages" lists what is not translated yet.`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
