import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A tap on a notification, a row of the inbox or a figure on a board has to
 * land on the record it is about. The server writes the address (`href` in
 * server/inbox-rules.ts, summary.ts and wherever a module notifies), the
 * module's own screens read it (`SCREENS`, src/view.ts) — and an address no
 * screen knows does not fail, it opens the start screen. So every address in
 * the server is held against the table of screens here.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Hands on the address its caller wrote. */
const PASSES_ON = new Set(['people.ts']);
/** Written on the spot, so it can be read here: a path, one of two, or none. */
const WRITTEN = /\bhref(?:: | = )((?:'[^']*'|`(?:\$\{[^}]*\}|[^`])*`|[^,;'`\n}])+)/g;
const PATHS = /'(\/[^']*)'|`(\/(?:\$\{[^}]*\}|[^`])*)`/g;

export interface Found {
  at: string;
  /** With a 1 where the record's own value goes; null when nothing readable stands there. */
  address: string | null;
}

function addressesIn(source: string, file: string): Found[] {
  const found: Found[] = [];
  for (const [match, value = ''] of source.matchAll(WRITTEN)) {
    if (/^(?:string|null\b(?!.*[?'`]))/.test(value)) continue; // a type, or no address at all
    const paths = [...value.matchAll(PATHS)].map((m) => (m[1] ?? m[2]!).replace(/\$\{[^}]*\}/g, '1'));
    if (paths.length === 0) found.push({ at: `${file}: ${match}`, address: null });
    for (const address of paths) found.push({ at: `${file}: ${match}`, address });
  }
  // `href,` takes a constant of the same name — which must stand in the file.
  if (/^\s*href,$/m.test(source) && !/\bconst href = /.test(source)) found.push({ at: `${file}: href,`, address: null });
  return found;
}

interface Screens {
  base: string;
  screens: Record<string, readonly string[] | null>;
}

function screensIn(source: string): Screens {
  const table = /const SCREENS: Screens<\w+> = (\{[\s\S]*?\n?\});/.exec(source)?.[1];
  if (!table) throw new Error('no SCREENS table');
  const base = /useView<\w+>\(SCREENS,[^\n]*\bbase: '([^']+)'/.exec(source)?.[1] ?? '/';
  return { base, screens: new Function(`return ${table}`)() as Screens['screens'] };
}

/** What is wrong with an address, or null when it opens a screen with what the screen needs. */
function problemOf(address: string | null, { base, screens }: Screens): string | null {
  if (address === null) return 'write the address where it is used, so it can be checked';
  if (!address.startsWith(`${base}#`)) return `starts with ${base}#`;
  const [name = '', query = ''] = address.slice(base.length + 1).split('?', 2);
  if (!Object.hasOwn(screens, name)) return `no screen "${name}"`;
  const fields = screens[name];
  if (!fields) return `"${name}" has no address`;
  const given = [...new URLSearchParams(query).keys()];
  const unknown = given.filter((k) => !fields.includes(k) && !fields.includes(`${k}?`));
  if (unknown.length > 0) return `"${name}" does not read ${unknown.join(', ')}`;
  const missing = fields.filter((f) => !f.endsWith('?') && !given.includes(f));
  return missing.length > 0 ? `"${name}" needs ${missing.join(', ')}` : null;
}

const modules = readdirSync(join(ROOT, 'modules')).filter((d) => /^mod-\d\d-/.test(d)).map((d) => join('modules', d));

describe('an address the server writes opens a screen', () => {
  let addresses = 0;
  for (const dir of [...modules, 'scripts/module-template']) {
    const server = join(ROOT, dir, 'server');
    if (!existsSync(server)) continue;
    // Staff of the shop work behind /admin, in a table of their own.
    const app = ['src/components/AdminApp.tsx', 'src/App.tsx'].map((f) => join(ROOT, dir, f)).find((f) => existsSync(f))!;
    const found = readdirSync(server, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !PASSES_ON.has(f))
      .flatMap((f) => addressesIn(readFileSync(join(server, f), 'utf8'), f));
    if (found.length === 0) continue;
    addresses += found.length;
    it(dir, () => {
      const screens = screensIn(readFileSync(app, 'utf8'));
      expect(found.map((f) => [f.at, problemOf(f.address, screens)]).filter(([, problem]) => problem)).toEqual([]);
    });
  }

  it('finds them', () => expect(addresses).toBeGreaterThan(100));
});

describe('the check itself', () => {
  const table = screensIn("const SCREENS: Screens<View> = {\n  list: ['status?'],\n  record: ['id'],\n  draft: null,\n};\nuseView<View>(SCREENS, { name: 'list' }, { base: '/admin' });");
  it.each([
    ['/admin#list', null],
    ['/admin#list?status=open', null],
    ['/admin#record?id=1', null],
    ['/records/1', 'starts with /admin#'],
    ['/#list', 'starts with /admin#'],
    ['/admin#records?id=1', 'no screen "records"'],
    ['/admin#record', '"record" needs id'],
    ['/admin#list?state=open', '"list" does not read state'],
    ['/admin#draft', '"draft" has no address'],
  ])('%s: %s', (address, problem) => expect(problemOf(address, table)).toBe(problem));

  it('reads both ways of a choice, and refuses what it cannot read', () => {
    expect(addressesIn("href: open ? '/#a' : `/#b?id=${x.id}`, title: '/no'", 'f').map((f) => f.address)).toEqual(['/#a', '/#b?id=1']);
    expect(addressesIn('href: linkTo(row)', 'f').map((f) => f.address)).toEqual([null]);
    expect(addressesIn('  href,\n', 'f').map((f) => f.address)).toEqual([null]);
    expect(addressesIn('href: null, href: string | null;', 'f')).toEqual([]);
  });
});

describe('what a shell and a phone make of it', () => {
  const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
  const SHELLS = ['modules/mod-15-workspace', 'modules/mod-16-mosaic'];

  it('is one piece of code in both shells', () => {
    for (const file of ['src/wanted.ts', 'src/frame.ts', 'src/components/ModuleFrame.tsx', 'src/components/Inbox.tsx']) {
      expect(read(join(SHELLS[1]!, file)), file).toBe(read(join(SHELLS[0]!, file)));
    }
  });

  it('is handed on from the inbox and from a notification', () => {
    for (const shell of SHELLS) {
      expect(read(join(shell, 'src/components/Inbox.tsx'))).toContain("onOpen(item.module, item.href ?? '/')");
      expect(read(join(shell, 'src/App.tsx'))).toMatch(/<Inbox\s+onOpen=\{(?:openModule|\(moduleId, path\) => \{)/);
      expect(read(join(shell, 'src/App.tsx'))).toContain('useWanted(ready && !loggedOut, ({ module, path }) => {');
    }
  });
});
