/**
 * The module generator (scripts/new-module.mjs) and the copy-in files it
 * relies on.
 *
 * The generator's promise is that a new module starts from the catalogue's
 * conventions — multi-user access included — rather than from whichever module
 * someone copied last. That only holds while the files it copies are still the
 * ones every module carries, so this suite checks both: what the generator
 * writes, and that the shared files have not drifted apart between modules.
 * Offline by construction: it writes into a temp directory and installs nothing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  COPY_IN,
  expectedCopy,
  GUARDED,
  overlapCandidates,
  readCatalogue,
  registryEntry,
  scaffold,
  tokensFor,
  VARIANTS,
} from '../../scripts/new-module.mjs';
import { modules } from '../../modules/registry.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const options = {
  n: 42,
  slug: 'example-module',
  title: 'Example Module',
  label: 'Example',
  description: 'An example.',
  port: 3042,
  scope: '2–3 WKS',
};

const scratch = mkdtempSync(join(tmpdir(), 'new-module-'));
const out = join(scratch, 'mod-42-example-module');
const written: string[] = scaffold(options, out);
const read = (rel: string) => readFileSync(join(out, rel), 'utf8');

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

describe('what the generator writes', () => {
  it('fills every template token', () => {
    for (const rel of written) expect(read(rel), rel).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it('leaves nothing of the reference module behind', () => {
    for (const rel of written) {
      const text = read(rel);
      expect(text, rel).not.toMatch(/mod-03|mod03|MOD-03|inventory/i);
    }
  });

  it('names the module consistently', () => {
    const tokens = tokensFor(options);
    expect(JSON.parse(read('package.json')).name).toBe(`@0815software/${tokens.ID}`);
    expect(JSON.parse(read('package-lock.json')).name).toBe(`@0815software/${tokens.ID}`);
    expect(read('server/access.ts')).toContain(`export const MODULE_SLUG = '${options.slug}';`);
    expect(read('server/summary.ts')).toContain(`export const MODULE_ID = '${tokens.ID}';`);
    expect(read('server/auth.ts')).toContain(`'mod42_session'`);
    expect(read('server/config.ts')).toContain(`env.PORT, ${options.port},`);
  });

  it('starts multi-user: sessions carry a level and the gate enforces the policy', () => {
    expect(read('server/auth.ts')).toContain("import { accessPolicy } from './access.js';");
    expect(read('server/auth.ts')).toMatch(/export function requireAuth\([^)]*policy = accessPolicy/);
    expect(read('server/sso.ts')).toContain('accessLevelFor(perms, MODULE_SLUG)');
    expect(read('server/app.ts')).toContain('access: accessOf(res)');
    expect(read('src/components/ItemsView.tsx')).toContain('canManage');
    expect(read('test/access.test.ts')).toBe(readFileSync(join(root, 'modules/mod-03-inventory-management/test/access.test.ts'), 'utf8'));
  });

  it('writes the canonical copy-ins, with what they need from the module beside them', () => {
    for (const rel of GUARDED as string[]) expect(written, rel).toContain(rel);
    expect(read('server/auth.ts')).toContain(".update(`session.${payload}`)");
    expect(read('test/handoff.test.ts')).toContain("import { buildApp } from './fixture.js';");
    expect(read('test/upgrade.test.ts')).toContain("import { seedForUpgrade } from './fixture.js';");
    expect(read('test/fixture.ts')).toContain('export function buildApp(');
  });

  it('speaks every language from the start, with nothing left to translate', async () => {
    const { check, languagesOf, textsOfModule } = await import(join(root, 'modules/mod-03-inventory-management/scripts/messages.mjs'));
    const texts = textsOfModule(out);
    expect(texts.past).toEqual([]);
    for (const language of languagesOf(out) as string[]) {
      const { missing, unused, wrong } = await check(language, out, texts);
      expect({ language, missing, unused, wrong }).toEqual({ language, missing: { messages: [], server: [] }, unused: { messages: [], server: [] }, wrong: [] });
    }
    expect(read('server/index.ts')).toContain('await speakAtHome(languageFromEnv());');
    expect(read('server/app.ts')).toContain("app.use(['/api/summary', '/api/inbox'], inReadersLanguage);");
    for (const rel of ['src/App.tsx', 'src/components/Login.tsx']) expect(read(rel)).toContain('<LanguagePicker');
    expect(read('.env.example')).toMatch(/^# DEFAULT_LANGUAGE=/m);
    expect(JSON.parse(read('package.json')).scripts.messages).toBe('node scripts/messages.mjs');
  });

  it('takes a title with an apostrophe, an ampersand or a brace', async () => {
    const tricky = join(scratch, 'tricky');
    scaffold({ ...options, title: "People's {R&D} `${x}` \\", description: 'Says "hello".' }, tricky);
    const file = (rel: string) => readFileSync(join(tricky, rel), 'utf8');
    for (const rel of walk(tricky).filter((f) => /\.tsx?$/.test(f))) {
      await expect(transformWithOxc(readFileSync(rel, 'utf8'), rel), rel).resolves.toBeTruthy();
    }
    expect(JSON.parse(file('package.json')).description).toBe('MOD-42 People\'s {R&D} `${x}` \\ — Says "hello".');
    expect(file('server/mcp-tools.ts')).toContain("title: 'MOD-42 People\\'s");
    expect(file('README.md')).toContain("People's {R&D}");
    // The title is a text of the screens, so the catalogue has it as its key.
    const { default: de } = await import(join(tricky, 'shared/locales/de.ts'));
    expect(de.messages).toHaveProperty(["PEOPLE'S {R&D} `${X}` \\"]);
  });

  it('only registers a module that is there already', () => {
    // --out keeps it away from modules/; a wrong name proves which branch ran, and registers nothing.
    const dir = join(scratch, 'there');
    scaffold(options, dir);
    const run = spawnSync(process.execPath, [join(root, 'scripts/new-module.mjs'), '--n', '43', '--slug', 'other', '--title', 'Other', '--label', 'Other', '--out', dir, '--register'], { encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/is @0815software\/mod-42-example-module, not mod-43-other/);
  });

  it('writes no single-admin wording into the new README', () => {
    expect(read('README.md')).not.toMatch(/one staff admin|single admin login by design/i);
    expect(read('README.md')).toContain('## Users and access levels');
  });

  it('proposes a registry entry with no structural field the drift suite would refuse', () => {
    const entry = registryEntry(options);
    const existing = modules[0] as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(Object.keys(existing).sort());
    expect(entry.services.required).toEqual([]);
  });
});

describe('what every module directory has', () => {
  const dirs = [...(modules as { id: string }[]).map((m) => join(root, 'modules', m.id)), out];

  it('a .gitignore that keeps the database and the secrets out of git', () => {
    for (const dir of dirs) {
      const lines = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n');
      for (const entry of ['node_modules/', 'dist/', '*.db', '*.db-wal', '.env']) expect(lines, `${dir}: ${entry}`).toContain(entry);
    }
  });

  it('an .env.example that names every setting its config.ts reads', () => {
    for (const dir of dirs) {
      const example = readFileSync(join(dir, '.env.example'), 'utf8');
      const read = [...readFileSync(join(dir, 'server/config.ts'), 'utf8').matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!);
      expect([...new Set(read)].filter((name) => name !== 'NODE_ENV' && !new RegExp(`^(# )?${name}=`, 'm').test(example)), dir).toEqual([]);
    }
  });

  it('SSO that asks PS-01 again as often as the operator says', () => {
    for (const dir of dirs.filter((d) => existsSync(join(d, 'server/sso.ts')))) {
      const config = readFileSync(join(dir, 'server/config.ts'), 'utf8');
      expect(config, dir).toContain('env.SESSION_REVALIDATE_SECONDS');
      expect(config, dir).toContain('env.SESSION_REVALIDATE_GRACE_SECONDS');
    }
  });
});

describe('the copy-in files are still shared', () => {
  // Every module that carries one of these must carry exactly what the
  // generator would write for it — the reference copy, renumbered — or
  // "copied from the reference" would quietly mean "copied from one variant".
  // The list (GUARDED) and its few whole-file exceptions (VARIANTS) live in
  // scripts/new-module.mjs, beside `--sync`, which rewrites the copies. What a
  // module needs beyond a copy-in goes into a file of its own: server/tokens.ts,
  // scripts/backup-files.mjs, test/fixture.ts.
  type Entry = { id: string; n: string; slug: string; title: string; label: string; defaultPort: number };
  const entries = modules as Entry[];
  const variants = VARIANTS as Record<string, { modules: string[]; why: string }>;
  const copyOf = (id: string, rel: string): string | null => {
    try {
      return readFileSync(join(root, 'modules', id, rel), 'utf8');
    } catch {
      return null;
    }
  };
  const drifted = (rel: string, read: (id: string) => string | null): string[] =>
    entries
      .filter((mod) => !(variants[rel]?.modules ?? []).includes(mod.id))
      .filter((mod) => {
        const text = read(mod.id);
        return text !== null && text !== expectedCopy(rel, mod);
      })
      .map((mod) => mod.id);

  for (const rel of GUARDED as string[]) {
    it(`${rel} is the reference copy in every module that has it`, () => {
      expect(COPY_IN).toContain(rel);
      expect(drifted(rel, (id) => copyOf(id, rel)), `${rel} has drifted — node scripts/new-module.mjs --sync`).toEqual([]);
    });
  }

  it('checks enough modules to mean something', () => {
    // A guard that silently found no copies would pass forever.
    const carriers = (rel: string) => entries.filter((m) => copyOf(m.id, rel) !== null).length;
    expect(carriers('server/auth.ts') - variants['server/auth.ts']!.modules.length).toBeGreaterThanOrEqual(14);
    expect(carriers('server/sso.ts')).toBeGreaterThanOrEqual(14);
    expect(carriers('scripts/backup.mjs')).toBe(entries.length);
    expect(carriers('test/handoff.test.ts')).toBeGreaterThanOrEqual(12);
    expect(carriers('test/upgrade.test.ts')).toBeGreaterThanOrEqual(15);
  });

  it('would notice one altered byte in one module', () => {
    const victim = entries.find((m) => m.id === 'mod-04-invoice-billing')!;
    for (const rel of ['server/auth.ts', 'scripts/backup.mjs', 'test/upgrade.test.ts']) {
      const altered = (id: string) => (id === victim.id ? `${copyOf(id, rel)} ` : copyOf(id, rel));
      expect(drifted(rel, altered)).toEqual([victim.id]);
    }
  });

  it('keeps the variants few, named and real', () => {
    for (const [rel, { modules: ids, why }] of Object.entries(variants)) {
      expect(GUARDED).toContain(rel);
      expect(why.length).toBeGreaterThan(20);
      for (const id of ids) {
        expect(copyOf(id, rel), `${id} is listed as a variant of ${rel} but has none`).not.toBeNull();
        expect(copyOf(id, rel)).not.toBe(expectedCopy(rel, entries.find((m) => m.id === id)!));
      }
    }
    // The auth variants authenticate their own users; were one to grow a staff
    // SSO login or a shell handoff, it would need the shared auth.ts after all.
    for (const id of variants['server/auth.ts']!.modules) {
      expect(copyOf(id, 'server/sso.ts'), id).toBeNull();
      expect(copyOf(id, 'server/handoff.ts'), id).toBeNull();
    }
  });

  it('lists only files the reference module has', () => {
    const files = walk(join(root, 'modules/mod-03-inventory-management')).filter((p) => !p.includes('node_modules'));
    for (const rel of COPY_IN) expect(files).toContain(join(root, 'modules/mod-03-inventory-management', rel));
  });
});

describe('the levels a module asks for are written down', () => {
  it('in test/access-levels.txt, asked of the real app, wherever there is a policy', () => {
    const withPolicy = (modules as { id: string }[]).filter((m) => existsSync(join(root, 'modules', m.id, 'server/access.ts')));
    expect(withPolicy.length).toBeGreaterThan(10);
    for (const { id } of withPolicy) {
      for (const file of ['test/access-levels.test.ts', 'test/access-levels.txt']) expect(existsSync(join(root, 'modules', id, file)), `${id}/${file}`).toBe(true);
    }
  });
});

describe('the business date is one file', () => {
  // Not a copy-in — only modules that date things carry it — but where it is,
  // it is MOD-04's file to the byte: "today" past midnight was fixed there
  // first, and a fix to one copy must not leave the others on UTC. Each
  // module also declares BUSINESS_TIMEZONE (registry.test.ts holds that).
  it('server/business-date.ts is MOD-04\'s copy in every module that has it', () => {
    const reference = readFileSync(join(root, 'modules/mod-04-invoice-billing/server/business-date.ts'), 'utf8');
    const carriers = (modules as { id: string; env: { optional: string[] } }[]).filter((m) => existsSync(join(root, 'modules', m.id, 'server/business-date.ts')));
    expect(carriers.length).toBeGreaterThan(1);
    for (const mod of carriers) {
      expect(readFileSync(join(root, 'modules', mod.id, 'server/business-date.ts'), 'utf8'), mod.id).toBe(reference);
      expect(mod.env.optional, mod.id).toContain('BUSINESS_TIMEZONE');
    }
  });
});

describe('is it a module at all? — the overlap check before anything is written', () => {
  const catalogue = readCatalogue();
  const homes = (title: string, slug: string, description: string) =>
    (overlapCandidates({ title, slug, description }, catalogue) as { id: string }[]).map((c) => c.id);

  // Each of these was once proposed as a module and belongs in an existing one.
  it.each([
    ['Time Off', 'time-off', 'Vacation requests, sick leave and holiday calendars.', 'mod-11-time-tracking'],
    ['Abwesenheiten', 'abwesenheiten', 'Urlaub und Krankenstand beantragen und freigeben.', 'mod-11-time-tracking'],
    ['Dunning', 'dunning', 'Payment reminders for overdue invoices.', 'mod-04-invoice-billing'],
    ['Delivery Notes', 'delivery-notes', 'Delivery notes for shipped goods.', 'mod-17-orders-delivery'],
    ['Stock Count', 'stock-count', 'Inventory counts per warehouse.', 'mod-03-inventory-management'],
    ['Projects & Tasks', 'project-tasks', 'Projects, tasks, milestones and a kanban board.', 'mod-11-time-tracking'],
  ])('%s → points at %s', (title, slug, description, home) => {
    expect(homes(title, slug, description)[0]).toBe(home);
  });

  it('lets a topic no module covers through', () => {
    expect(homes('Fleet', 'fleet', 'Vehicles, mileage logs and inspection due dates.')).toEqual([]);
    expect(homes('Knowledge', 'knowledge', 'Wiki articles and a knowledge base.')).toEqual([]);
  });

  it('says what a candidate covers, and what it lists as out of scope', () => {
    const [mod11] = (overlapCandidates({ title: 'Time Off', slug: 'time-off', description: 'Vacation and sick leave.' }, catalogue) as {
      id: string;
      covers: string[];
    }[]);
    expect(mod11!.covers).toContain('absence');
    const fake = [{ id: 'mod-99-x', title: 'X', label: 'X', readme: '# X\n\n## Out of scope\n\n- Vacation, sick leave.\n' }];
    expect(overlapCandidates({ title: 'Time Off', slug: 'time-off', description: '' }, fake)).toEqual([]);
  });

  const cli = (...args: string[]) => spawnSync(process.execPath, [join(root, 'scripts/new-module.mjs'), ...args], { encoding: 'utf8' });

  it('refuses without --justify when a module already covers the topic, and writes nothing', () => {
    const target = join(scratch, 'refused');
    const run = cli('--n', '43', '--slug', 'time-off', '--title', 'Time Off', '--label', 'Leave', '--description', 'Vacation and sick leave.', '--out', target);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('mod-11-time-tracking');
    expect(run.stderr).toContain('--justify');
    expect(existsSync(target)).toBe(false);
  });

  it('goes ahead with --justify and writes the reason into the README', () => {
    const target = join(scratch, 'justified');
    const reason = 'Shift rosters for shop staff, not recorded time — MOD-11 has no rosters.';
    const run = cli('--n', '43', '--slug', 'time-off', '--title', 'Time Off', '--label', 'Leave', '--description', 'Vacation and sick leave.', '--out', target, '--justify', reason);
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(target, 'README.md'), 'utf8')).toContain(`## Why a module of its own\n\n${reason}`);
  });
});
