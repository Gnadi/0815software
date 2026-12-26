/**
 * The backup coverage guard.
 *
 * `deploy/backup.sh` used to iterate a hardcoded list of service names. It ran
 * ps01…ps10, so PS-11 — every counterparty, VAT id and bank detail in the
 * stack — was never snapshotted, and no module was either, which is where the
 * invoices, offers and tickets live. A list nobody re-derives goes stale
 * silently, and a backup gap is invisible until the day it matters.
 *
 * So: every package that persists a database must ship the script and the npm
 * script that drives it, the script must be reached the same way in every
 * package, and the modules that keep files beside the database must copy those
 * too. Offline by construction — it reads source files, it boots nothing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modules, services } from '../../modules/registry.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

const packagePaths = [
  ...services.map((s) => `platform/${s.id}`),
  ...modules.map((m) => `modules/${m.id}`),
];

/** Env vars naming a directory a module persists files into, per the registry. */
function fileDirsOf(pkg: string): string[] {
  const mod = modules.find((m) => `modules/${m.id}` === pkg);
  if (!mod) return [];
  return (mod.env.optional ?? []).filter((name: string) => name.endsWith('_DIR'));
}

describe('backup coverage', () => {
  it('has a package to check', () => {
    // 15 services + 18 modules; if the registry shrinks, so does this suite,
    // and a silently empty test would defeat the whole point.
    expect(packagePaths.length).toBe(33);
  });

  for (const pkg of packagePaths) {
    describe(pkg, () => {
      const scriptPath = `${root}/${pkg}/scripts/backup.mjs`;

      it('ships scripts/backup.mjs', () => {
        expect(existsSync(scriptPath), `${pkg}/scripts/backup.mjs is missing`).toBe(true);
      });

      it('exposes it as `npm run backup`, which is what deploy/backup.sh calls', () => {
        const pkgJson = JSON.parse(readFileSync(`${root}/${pkg}/package.json`, 'utf8')) as {
          scripts: Record<string, string>;
        };
        expect(pkgJson.scripts.backup).toBe('node scripts/backup.mjs');
      });

      it('reads DATABASE_PATH and BACKUP_DIR, and uses the online backup API', () => {
        const src = readFileSync(scriptPath, 'utf8');
        expect(src).toContain('process.env.DATABASE_PATH');
        expect(src).toContain('process.env.BACKUP_DIR');
        // A plain file copy of a live SQLite database in WAL mode can be torn;
        // better-sqlite3's backup() is the consistent path.
        expect(src).toContain('.backup(');
      });

      const fileDirs = fileDirsOf(pkg);
      it(fileDirs.length > 0 ? `also copies ${fileDirs.join(', ')} — the files are not in the database` : 'copies no files directory it does not have', async () => {
        // backup.mjs is a copy-in; which directories it copies is the module's
        // own scripts/backup-files.mjs, held here to the registry's *_DIR vars.
        const listPath = `${root}/${pkg}/scripts/backup-files.mjs`;
        const listed: string[] = existsSync(listPath) ? (await import(listPath)).FILE_DIRS : [];
        expect([...listed].sort(), `${pkg} persists files under ${fileDirs.join(', ')}`).toEqual([...fileDirs].sort());
        if (listed.length > 0) expect(readFileSync(scriptPath, 'utf8')).toContain("new URL('./backup-files.mjs', import.meta.url)");
      });

      if (fileDirs.length > 0) {
        it('names each files folder <prefix>-<stamp> after its env var — the restore maps it back by that name', () => {
          // deploy/backup.mjs restores "storage-<stamp>" into STORAGE_DIR, and so
          // on. A folder named any other way would restore into nothing — so
          // the name is derived from the variable, never written per module.
          const src = readFileSync(scriptPath, 'utf8');
          expect(src).toContain("const prefix = name.slice(0, -'_DIR'.length).toLowerCase();");
          expect(src).toContain('process.env[name] || `./${prefix}`');
          expect(src).toContain('join(dir, `${prefix}-${stamp}`)');
        });
      }
    });
  }
});

describe('deploy/backup.sh and backup.mjs', () => {
  const sh = readFileSync(`${root}/deploy/backup.sh`, 'utf8');
  const mjs = readFileSync(`${root}/deploy/backup.mjs`, 'utf8');

  it('backup.sh is the cron entry point and hands over to backup.mjs run', () => {
    expect(sh).toContain('backup.mjs" run');
  });

  it('discovers the running containers instead of hardcoding them', () => {
    expect(mjs).toContain("['ps', '--services', '--status', 'running']");
    // The old hardcoded loop is what caused the gap this suite guards.
    expect(sh).not.toMatch(/for svc in ps01 ps02/);
    expect(mjs).not.toMatch(/ps01.*ps02/);
  });

  it('takes the stack directory as an argument, and does nothing without one', () => {
    // Generated stacks live outside deploy/; a cron line that forgot the
    // folder must not end in a backup of nothing at all.
    const res = spawnSync('sh', [fileURLToPath(new URL('../backup.sh', import.meta.url))], { encoding: 'utf8' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/which stack/);
  });

  it('drives every package the same way: node scripts/backup.mjs, without npm', () => {
    // The release images carry no npm (deploy/Dockerfile), so backup.mjs calls
    // what `npm run backup` would, and every package must say the same.
    expect(mjs).toContain("'node', 'scripts/backup.mjs'");
    expect(mjs).not.toMatch(/'npm', 'run'/);
  });

  it('starts and backs up every package with node alone, as the images do', () => {
    const packages = ['platform', 'modules'].flatMap((dir) =>
      readdirSync(join(root, dir)).filter((n) => /^(ps|mod)-\d+/.test(n)).map((n) => join(root, dir, n)),
    );
    for (const pkg of packages) {
      const { scripts } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
      expect(scripts.start, pkg).toBe('node dist/server/server/index.js');
      expect(scripts.backup, pkg).toBe('node scripts/backup.mjs');
    }
    for (const file of ['Dockerfile', 'module.Dockerfile']) {
      expect(readFileSync(join(root, 'deploy', file), 'utf8')).toContain('CMD ["node", "dist/server/server/index.js"]');
    }
  });

  it('fails loudly when nothing was backed up', () => {
    expect(mjs).toContain('nothing was backed up');
    expect(mjs).toContain('process.exitCode = 1');
  });
});
