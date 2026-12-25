/**
 * The texts of this module and their translations (copy-in, docs/LANGUAGES.md).
 *
 *   npm run messages            what is missing, unused, or written past t()
 *   npm run messages -- --write adds what is missing, untranslated (""), and
 *                               drops what is unused
 *
 * `test/i18n.test.ts` asks the same and fails: a screen in two languages is
 * worse than one in the wrong one, and nobody notices from the English side.
 *
 * It reads the code with the parser Vite brings, so it knows a text from a CSS
 * class. No dependency of its own.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSync } from 'vite';
import { describeRoute } from '../shared/route-words.ts';

/** Attributes and properties whose string a person reads. */
const READ = new Set(['title', 'label', 'placeholder', 'alt', 'hint', 'desc', 'description', 'empty', 'eyebrow', 'heading', 'subtitle', 'note', 'text', 'help', 'confirm', 'aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext']);
/** Attributes that never hold one. */
const NOT_READ = /^(class(Name)?|style|id|key|type|role|href|src|d|viewBox|points|fill|stroke.*|transform|accept|autoComplete|inputMode|pattern|htmlFor|name|value|download|rel|target|media|sizes|lang|preserveAspectRatio|data-.*|aria-(labelledby|describedby|controls|live|current|sort|expanded|pressed|haspopup|hidden))$/;
/** Functions that show their argument. */
const SHOWS = /^(set\w*(Error|Notice|Message|Problem|Info|Toast|Status|Hint|Done|Saved)|toast|notify|flash|alert|confirm|prompt)$/;
/** A table of what is shown for a value: STATUS_LABELS, KIND_NAMES. */
const LABELS = /(label|name|title|text|hint|word|caption|heading|message|description)s?$/i;
/** What the server puts in front of a person, by property. */
const SAID = new Set(['error', 'message', 'title', 'label', 'detail', 'hint', 'body', 'reason', 'note', 'problem', 'warning']);
/** And only on what a shell shows; elsewhere `unit: 'pcs'` is a value. */
const SAID_TO_SHELLS = new Set(['subtitle', 'unit', 'badge']);
const TO_SHELLS = /(^|\/)(summary|inbox-rules)\.ts$/;
/** Server files nobody reads the texts of on a screen: start-up, machines, AI apps, example data. What is marked `msg('…')` there still counts. */
const NOT_SAID = /(^|\/)(mcp|mcp-tools|config|guard|seed|index|manage|schema|schema-version|append-only|shutdown|openapi|cli)\.ts$/;

const LETTERS = /\p{L}{2}/u;
/** A sentence or a caption, as against 'stock', 'in_progress', 'application/json', '#fff'. */
export const looksRead = (s) => LETTERS.test(s) && (/\p{L}[\p{L}’',.:!?)…]*\s+[\p{L}(&·–—]/u.test(s) || /^[\p{Lu}][\p{Ll}]+[…!?.:]?$/u.test(s) || /^[\p{Lu}]{3,}([ …→↓↗].*)?$/u.test(s));

const ENTITIES = { amp: '&', nbsp: '\u00a0', lt: '<', gt: '>', quot: '"', apos: "'", hellip: '…', middot: '·', rarr: '→', larr: '←', mdash: '—', ndash: '–', rsquo: '’' };

/** Text between tags as JSX renders it: line breaks with their indentation are none. */
export function jsxText(raw) {
  const lines = raw.replace(/&(amp|nbsp|lt|gt|quot|apos|hellip|middot|rarr|larr|mdash|ndash|rsquo);/g, (_, name) => ENTITIES[name]).replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((line, i) => {
      let l = line.replace(/\t/g, ' ');
      if (i > 0) l = l.replace(/^ +/, '');
      if (i < lines.length - 1) l = l.replace(/ +$/, '');
      return l;
    })
    .filter((l) => l !== '')
    .join(' ');
}

/** A name for the hole an expression fills. */
export function holeName(node) {
  switch (node?.type) {
    case 'Identifier':
      return node.name;
    case 'MemberExpression': {
      const name = node.computed ? holeName(node.object) : node.property.name;
      return name === 'length' ? 'count' : name;
    }
    case 'CallExpression':
      return node.arguments.length > 0 ? holeName(node.arguments[0]) : node.callee.type === 'MemberExpression' ? holeName(node.callee.object) : 'value';
    case 'ChainExpression':
    case 'TSNonNullExpression':
    case 'TSAsExpression':
    case 'ParenthesizedExpression':
      return holeName(node.expression);
    case 'LogicalExpression':
      return holeName(node.left);
    default:
      return 'value';
  }
}

/** `No ${a.name} in ${b.name}` → "No {name} in {name2}", and the expression of each hole. */
export function template(node) {
  const holes = new Map();
  let text = node.quasis[0].value.cooked;
  node.expressions.forEach((e, i) => {
    const base = holeName(e).replace(/\W/g, '') || 'value';
    let name = base;
    for (let n = 2; holes.has(name); n++) name = `${base}${n}`;
    holes.set(name, e);
    text += `{${name}}${node.quasis[i + 1].value.cooked}`;
  });
  return { text, holes };
}

/** The texts an expression can be, as far as it says: both sides of a `? :`, a `??`. */
export function textsOf(node) {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node.value] : [];
    case 'TemplateLiteral':
      return [template(node).text];
    case 'ConditionalExpression':
      return [...textsOf(node.consequent), ...textsOf(node.alternate)];
    case 'LogicalExpression':
      return [...textsOf(node.left), ...textsOf(node.right)];
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
      return textsOf(node.expression);
    case 'BinaryExpression': {
      if (node.operator !== '+') return [];
      const [a, b] = [textsOf(node.left), textsOf(node.right)];
      return a.length === 1 && b.length === 1 && node.left.type !== 'Identifier' ? [a[0] + b[0]] : [];
    }
    default:
      return [];
  }
}

function walk(node, visit, parents = []) {
  if (visit(node, parents) === false) return;
  const chain = [...parents, node];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'typeAnnotation' || key === 'typeArguments' || key === 'returnType' || key === 'typeParameters') continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child === 'object' && typeof child.type === 'string') walk(child, visit, chain);
    }
  }
}

export function parse(file) {
  const code = readFileSync(file, 'utf8');
  const { program, errors } = parseSync(file, code);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0].message}`);
  return { code, program, walk: (visit) => walk(program, visit) };
}

const calleeName = (node) => (node.callee.type === 'Identifier' ? node.callee.name : node.callee.type === 'MemberExpression' && !node.callee.computed ? node.callee.property.name : '');
export const KNOWN = new Set(['t', 'tn', 'tx', 'msg', 'said', 'verbatim']);
const attributeName = (node) => (node.name.type === 'JSXNamespacedName' ? `${node.name.namespace.name}:${node.name.name.name}` : node.name.name);

/** Every text of one screen file, and every one that is not translated: { keys, past: [{ line, text }] }. */
export function screenTexts(file) {
  const { code, walk: over } = parse(file);
  const keys = [];
  const past = [];
  const lineOf = (node) => code.slice(0, node.start).split('\n').length;
  const report = (node, text) => past.push({ line: lineOf(node), text });
  over((node, parents) => {
    const parent = parents.at(-1);
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        return node.declaration !== undefined && node.declaration !== null;
      case 'TSTypeAliasDeclaration':
      case 'TSInterfaceDeclaration':
      case 'TSLiteralType':
        return false;
      case 'JSXElement':
        return node.openingElement.name.name !== 'style';
      case 'JSXText': {
        const text = jsxText(node.value).trim();
        if (LETTERS.test(text)) report(node, text);
        return false;
      }
      case 'JSXAttribute':
        if (NOT_READ.test(attributeName(node))) return false;
        if (node.value?.type === 'Literal' && LETTERS.test(node.value.value) && (READ.has(attributeName(node)) || looksRead(node.value.value))) report(node, node.value.value);
        return node.value?.type !== 'Literal';
      case 'CallExpression': {
        const name = calleeName(node);
        if (!KNOWN.has(name)) return true;
        const args = name === 'tn' ? [node.arguments[1], node.arguments[2]] : [node.arguments[0]];
        if (name === 't' || name === 'tx' || name === 'msg') {
          const texts = textsOf(args[0]);
          // t(label) shows a text marked with msg() where it was written.
          keys.push(...texts);
          if (args[0]?.type === 'TemplateLiteral' && args[0].expressions.length > 0) report(node, `${name}(\`…\`): a text with holes is t('… {name}', { name })`);
        } else if (name === 'tn') {
          const [one, other] = args.map((a) => textsOf(a)[0]);
          if (one === undefined || other === undefined) report(node, 'tn() needs both texts written out');
          else keys.push(`${one} | ${other}`);
        }
        // What is filled in may hold a text of its own.
        for (const arg of node.arguments) if (!args.includes(arg)) walk(arg, (n) => (n.type === 'CallExpression' && KNOWN.has(calleeName(n)) ? void keys.push(...(calleeName(n) === 'verbatim' || calleeName(n) === 'said' ? [] : textsOf(n.arguments[0]))) : undefined));
        return false;
      }
      case 'TemplateLiteral':
      case 'Literal': {
        const texts = textsOf(node);
        if (texts.length === 0) return true;
        const bare = texts[0].replace(/\{\w+\}/g, ' ').trim();
        const holds = parents.findLast((p) => p.type === 'JSXExpressionContainer' || p.type === 'Property' || p.type === 'CallExpression' || p.type === 'BinaryExpression' || p.type === 'JSXAttribute' || p.type === 'SwitchCase' || p.type === 'NewExpression' || p.type === 'VariableDeclarator' || p.type === 'ThrowStatement');
        // Compared, or a key: not shown.
        if (holds?.type === 'BinaryExpression' && holds.operator !== '+') return false;
        if (parent?.type === 'MemberExpression' || holds?.type === 'SwitchCase') return false;
        if (parent?.type === 'Property' && parent.key === node) return false;
        if (parent?.type === 'TSEnumMember') return false;
        // const STATUS_LABELS = { open: 'OPEN' }
        const table = parents.findLast((p) => p.type === 'VariableDeclarator');
        const shown =
          (table?.init?.type !== 'ArrowFunctionExpression' && LABELS.test(table?.id.name ?? '') && holds?.type === 'Property' && LETTERS.test(bare)) ||
          (holds?.type === 'JSXExpressionContainer' && LETTERS.test(bare)) ||
          (holds?.type === 'Property' && !holds.computed && READ.has(holds.key.name ?? holds.key.value) && LETTERS.test(bare) && !/^[a-z0-9_-]+$/.test(bare)) ||
          (holds?.type === 'CallExpression' && SHOWS.test(calleeName(holds)) && LETTERS.test(bare) && !/^[a-z0-9_-]+$/.test(bare)) ||
          (/\p{L}.*\s.*\p{Ll}/u.test(bare) && looksRead(bare));
        if (shown) report(node, texts[0]);
        return true;
      }
      default:
        return true;
    }
  });
  return { keys, past };
}

/** Every text the server file may send to a screen; `written` are those of its own documents and mails (`t()`, server/language.ts). */
export function serverTexts(file, markedOnly = false) {
  const { walk: over } = parse(file);
  const keys = [];
  const written = [];
  // 'otp_required' is for a program.
  const add = (node) => keys.push(...textsOf(node).filter((s) => LETTERS.test(s.replace(/\{\w+\}/g, '')) && !/^[a-z0-9]+([_.-][a-z0-9]+)+$/.test(s)));
  over((node) => {
    if (node.type === 'TSInterfaceDeclaration' || node.type === 'TSTypeAliasDeclaration') return false;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const name = node.callee.name;
      // Marked by hand: also 'due_diligence', which looks like a code.
      if (name === 'msg') keys.push(...textsOf(node.arguments[0]).filter((s) => LETTERS.test(s.replace(/\{\w+\}/g, ''))));
      if (name === 't') written.push(...textsOf(node.arguments[0]));
      if (name === 'tn') written.push(textsOf(node.arguments[1])[0] + ' | ' + textsOf(node.arguments[2])[0]);
    }
    if (markedOnly) return true;
    if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && /\wError$/.test(node.callee.name) && !['TypeError', 'RangeError', 'SyntaxError'].includes(node.callee.name)) {
      // DomainError(422, 'text', details), or a text first.
      const at = node.arguments[0]?.type === 'Literal' && typeof node.arguments[0].value === 'number' ? 1 : 0;
      add(node.arguments[at]);
    }
    // const message = late ? '…' : '…';
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && SAID.has(node.id.name) && node.init) add(node.init);
    if (node.type === 'Property' && !node.computed) {
      const name = node.key.name ?? node.key.value;
      if (SAID.has(name) || (TO_SHELLS.test(file) && SAID_TO_SHELLS.has(name))) add(node.value);
    }
    return true;
  });
  // `error: t('…')` is written, not recognised.
  return { keys: keys.filter((k) => !written.includes(k)), written };
}

/** Drawn or looked after without words of its own, or the translating itself. */
const NO_TEXTS = /^src\/(i18n\.tsx|qr\/.*|pwa\/register\.ts)$/;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function filesIn(dir, ext) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && ext.test(e.name) && !e.name.endsWith('.d.ts'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

/** What the change log calls this module's routes: test/access-levels.txt has them all, else server/app.ts. */
function wordsOfRoutes(root) {
  if (!existsSync(join(root, 'src/components/ChangeLog.tsx'))) return [];
  const list = join(root, 'test/access-levels.txt');
  const source = readFileSync(existsSync(list) ? list : join(root, 'server/app.ts'), 'utf8');
  const routes = [...source.matchAll(/\b(POST|PUT|PATCH|DELETE) (\/api\/\S+)|\bapp\.(post|put|patch|delete)\(\s*'(\/api\/[^']+)'/g)];
  // Where the staff's routes stand under a base of their own, only they are in the log's view: `<ChangeLog base="/api/admin">`.
  const base = filesIn(join(root, 'src'), /\.tsx$/).map((f) => /<ChangeLog\b[^]*?\bbase="([^"]+)"/.exec(readFileSync(f, 'utf8'))?.[1]).find(Boolean) ?? '/api';
  const words = routes.flatMap(([, method, path, called, at]) => {
    if (!(path ?? at).startsWith(`${base}/`)) return [];
    const { what, part } = describeRoute(`${method ?? called.toUpperCase()} ${path ?? at}`, null, base);
    return [what, part];
  });
  return [...new Set(words)].filter((w) => w !== '' && !w.startsWith(':'));
}

/** Everything one module says: { messages: Map(key → files), server: Map, past: [{ file, line, text }] }. */
export function textsOfModule(root = ROOT) {
  const messages = new Map();
  const server = new Map();
  const past = [];
  const note = (map, key, file) => map.set(key, [...(map.get(key) ?? []), file]);
  for (const path of filesIn(join(root, 'src'), /\.tsx?$/)) {
    const file = relative(root, path);
    const found = screenTexts(path);
    for (const key of found.keys) note(messages, key, file);
    if (!NO_TEXTS.test(file)) for (const p of found.past) past.push({ file, ...p });
  }
  for (const path of [...filesIn(join(root, 'server'), /\.ts$/), ...filesIn(join(root, 'shared'), /\.ts$/)]) {
    const file = relative(root, path);
    if (file.startsWith('shared/locales/')) continue;
    const found = serverTexts(path, NOT_SAID.test(`/${file}`));
    for (const key of found.keys) note(server, key, file);
    for (const key of found.written) note(messages, key, file);
  }
  for (const word of wordsOfRoutes(root)) note(messages, `${word}{#log}`, 'shared/route-words.ts');
  return { messages, server, past };
}

const readCatalog = async (file) => (existsSync(file) ? (await import(`${pathToFileURL(file).href}?${process.hrtime.bigint()}`)).default : { messages: {}, server: {} });

/** The languages that have a catalogue here. */
export const languagesOf = (root = ROOT) =>
  readdirSync(join(root, 'shared', 'locales'))
    .map((f) => /^([a-z]{2,3})\.ts$/.exec(f)?.[1])
    .filter((l) => l !== undefined);

const holesOf = (text) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(' ');

/**
 * What is wrong with one language. `common` is the shared files' catalogue;
 * what is unused in it is known only from all modules together
 * (deploy/test/languages.test.ts).
 */
export async function check(language, root = ROOT, texts = textsOfModule(root)) {
  const dir = join(root, 'shared', 'locales');
  const [common, own] = [await readCatalog(join(dir, `${language}.common.ts`)), await readCatalog(join(dir, `${language}.ts`))];
  const missing = { messages: [], server: [] };
  const unused = { messages: [], server: [] };
  const wrong = [];
  for (const section of ['messages', 'server']) {
    // An entry `--write` made and nobody filled in is as good as none.
    const filled = (t) => t !== undefined && (typeof t === 'string' ? [t] : Object.values(t)).every((form) => form !== '');
    for (const key of texts[section].keys()) if (!filled(common[section][key]) && !filled(own[section][key])) missing[section].push(key);
    for (const key of Object.keys(own[section])) {
      if (!texts[section].has(key)) unused[section].push(key);
      if (key in common[section]) wrong.push(`${key}: also in ${language}.common.ts`);
    }
    for (const [key, translation] of [...Object.entries(common[section]), ...Object.entries(own[section])]) {
      const forms = typeof translation === 'string' ? [translation] : Object.values(translation);
      const counted = section === 'messages' && key.includes(' | ');
      if (counted !== (typeof translation !== 'string')) wrong.push(`${key}: ${counted ? 'needs { one, other }' : 'is one text, not several'}`);
      for (const form of forms) {
        const allowed = holesOf(counted ? key : key.replace(/\{#[^}]*\}/g, ''));
        // "one" may drop the number: "ein Auftrag".
        if (form !== '' && holesOf(form) !== allowed && !(counted && holesOf(form).split(' ').every((h) => h === '' || allowed.split(' ').includes(h)))) wrong.push(`${key}: the translation has other holes (${holesOf(form) || 'none'})`);
      }
    }
  }
  return { missing, unused, wrong, common, own };
}

const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

export function writeCatalog(file, language, { messages, server }, what) {
  const value = (v) => (typeof v === 'string' ? quote(v) : `{ ${Object.entries(v).map(([k, s]) => `${k}: ${quote(s)}`).join(', ')} }`);
  const block = (o) => Object.keys(o).sort((a, b) => (a < b ? -1 : 1)).map((k) => `    ${quote(k)}: ${value(o[k])},\n`).join('');
  writeFileSync(
    file,
    `import type { Catalog } from '../i18n.js';\n\n/** ${what} (docs/LANGUAGES.md). Written by hand; \`npm run messages -- --write\` keeps the keys. */\nexport default {\n  messages: {\n${block(messages)}  },\n  server: {\n${block(server)}  },\n} satisfies Catalog;\n`,
  );
}

async function main(args) {
  const texts = textsOfModule();
  for (const p of texts.past) console.log(`${p.file}:${p.line}  not translated: ${p.text}`);
  let bad = texts.past.length;
  for (const language of languagesOf()) {
    const { missing, unused, wrong, own } = await check(language);
    for (const section of ['messages', 'server']) {
      for (const key of missing[section]) console.log(`${language} ${section}  missing: ${key}   (${texts[section].get(key)[0]})`);
      for (const key of unused[section]) console.log(`${language} ${section}  unused: ${key}`);
      bad += missing[section].length + unused[section].length;
      if (args.includes('--write')) {
        for (const key of unused[section]) delete own[section][key];
        for (const key of missing[section]) own[section][key] ??= section === 'messages' && key.includes(' | ') ? { one: '', other: '' } : '';
      }
    }
    for (const w of wrong) console.log(`${language}  ${w}`);
    bad += wrong.length;
    if (args.includes('--write')) writeCatalog(join(ROOT, 'shared', 'locales', `${language}.ts`), language, own, "The module's own texts");
  }
  console.log(`${texts.messages.size} texts on the screens, ${texts.server.size} from the server, ${bad} to do`);
  if (bad > 0 && !args.includes('--write')) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
