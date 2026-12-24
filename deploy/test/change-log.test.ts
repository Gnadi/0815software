import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * "Every write names the person" holds only where the log is mounted, and above
 * the routes it is to see: one defined before it is not recorded.
 */
const MODULES = fileURLToPath(new URL('../../modules/', import.meta.url));

/** Modules without one, and why. */
const WITHOUT: Record<string, string> = {
  'mod-01': 'its users are customers; what staff do there is in its own tables',
  'mod-15': "a person's own boards; administration happens in PS-01, which records it",
  'mod-16': "a person's own boards; administration happens in PS-01, which records it",
};
/** Staff there are of one kind (docs/ACCESS-LEVELS.md): whoever sees the screens may read the log. */
const ONE_LEVEL: Record<string, string> = {
  'mod-07': 'its staff sign in to /admin and nobody else does',
  'mod-09': 'the menu of role admin; clients have another one',
};
/** Where a request has a person: above it stand the routes for the public and for machines. */
const GATE = /app\.use\('\/api(?:\/admin)?', (?:requireAuth\(|\(req, res, next\) => \{)/g;

describe('who changed what', () => {
  for (const dir of readdirSync(MODULES).filter((d) => /^mod-\d\d-/.test(d))) {
    const file = join(MODULES, dir, 'server/app.ts');
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    const mounted = source.indexOf('mountChangeLog(app');
    if (dir.slice(0, 6) in WITHOUT) {
      it(`${dir} has no change log: ${WITHOUT[dir.slice(0, 6)]}`, () => expect(mounted).toBe(-1));
      continue;
    }
    it(`${dir} records every write made with a session`, () => {
      expect(mounted).toBeGreaterThan(-1);
      const gate = [...source.matchAll(GATE)].at(-1)?.index ?? -1;
      expect(gate, 'no session gate found').toBeGreaterThan(-1);
      expect(mounted).toBeGreaterThan(gate);
      expect(source.slice(gate, mounted).match(/app\.(?:post|put|patch|delete)\(/g), 'writes nobody records').toBeNull();
    });
    it(`${dir} shows it, to those who manage it`, () => {
      const app = ['src/components/AdminApp.tsx', 'src/App.tsx'].map((f) => join(MODULES, dir, f)).find((f) => existsSync(f))!;
      const screens = readFileSync(app, 'utf8');
      expect(screens).toMatch(/\{view(?:\.name)? === 'changes' && <ChangeLog /);
      const entry = screens.split('\n').findIndex((line) => /name: 'changes' \}|(?:view|name): 'changes'.*label/.test(line) && !/^\s*(?:type|\|)/.test(line));
      expect(entry, 'no way there in the menu').toBeGreaterThan(-1);
      if (dir.slice(0, 6) in ONE_LEVEL) return;
      const lines = screens.split('\n');
      const inMenu = /manage: true|level: 'manage'/.test(lines[entry]!);
      expect(inMenu || /access === 'manage' &&/.test(lines[entry - 1]!), `offered below that level: ${lines[entry]!.trim()}`).toBe(true);
    });
  }
});
