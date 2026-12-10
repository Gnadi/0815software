#!/usr/bin/env node
/**
 * Online, consistent SQLite backup via better-sqlite3's backup API.
 *   DATABASE_PATH  source database   (default ./data.db)
 *   BACKUP_DIR     snapshot target   (default ./backups)
 *
 * A module that keeps files beside its database names their directories in
 * `scripts/backup-files.mjs` (`export const FILE_DIRS = ['STORAGE_DIR']`); each
 * is copied as "<prefix>-<stamp>" next to the snapshot, its default being
 * "./<prefix>". The name is derived, not written per module, because
 * deploy/backup.mjs restores "storage-<stamp>" into STORAGE_DIR by exactly that
 * rule — a folder named any other way would restore into nothing.
 *
 * Restore = stop the module, replace DATABASE_PATH with a snapshot (and each
 * files directory with its copy), start it again; pending migrations apply on
 * boot.
 *
 * The snapshot lands on the SAME volume as the source by default, which
 * protects against a bad deploy but not against losing the volume — copy
 * BACKUP_DIR off the host too, which is what deploy/backup.sh is for.
 */
import Database from 'better-sqlite3';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const src = process.env.DATABASE_PATH ?? './data.db';
const dir = process.env.BACKUP_DIR ?? './backups';
mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = join(dir, `backup-${stamp}.db`);

const db = new Database(src, { readonly: true, fileMustExist: true });
await db.backup(dest);
db.close();
console.log(`[backup] ${src} -> ${dest}`);

// Files on disk are not in the database. Copying them alongside the snapshot
// means one restore brings back a whole module — a database without its files
// would restore a catalogue of things that are gone.
const filesConfig = new URL('./backup-files.mjs', import.meta.url);
/** @type {string[]} */
const fileDirs = existsSync(filesConfig) ? (await import(filesConfig.href)).FILE_DIRS : [];
for (const name of fileDirs) {
  if (!/^[A-Z][A-Z0-9]*_DIR$/.test(name)) throw new Error(`[backup] ${name}: FILE_DIRS names env vars ending in _DIR`);
  const prefix = name.slice(0, -'_DIR'.length).toLowerCase();
  const filesSrc = process.env[name] || `./${prefix}`;
  if (!existsSync(filesSrc)) continue;
  const filesDest = join(dir, `${prefix}-${stamp}`);
  cpSync(filesSrc, filesDest, { recursive: true });
  console.log(`[backup] ${filesSrc} -> ${filesDest}`);
}
