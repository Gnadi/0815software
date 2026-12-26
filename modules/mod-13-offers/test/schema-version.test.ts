import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../server/db.js';
import { SCHEMA_HASH, SCHEMA_VERSION } from '../server/schema-version.js';
import { bringUp } from '../server/schema.js';

/** Upgrades happen whole, and only forwards (server/schema.ts). */
describe('the schema version', () => {
  afterEach(() => void vi.useRealTimers());

  it('goes up with every change of the schema', () => {
    // Some report views carry the clock changes from last year on (server/business-date.ts)
    // and so read differently every year. That is no change of the schema.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-01T12:00:00Z') });
    const db = openDb(':memory:');
    const sql = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").raw().all();
    const hash = createHash('sha256').update(JSON.stringify(sql)).digest('hex').slice(0, 16);
    expect(
      hash,
      `The schema changed. In server/schema-version.ts raise SCHEMA_VERSION (unless it was already raised since the last release) and set SCHEMA_HASH to '${hash}'.`,
    ).toBe(SCHEMA_HASH);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    // FULL: a commit is on the disk before it is confirmed (docs/BACKUP-RESTORE.md).
    expect(db.pragma('synchronous', { simple: true })).toBe(2);
  });

  it('keeps an older build off a newer database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'schema-'));
    try {
      const db = openDb(join(dir, 'data.db'));
      db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
      db.close();
      expect(() => openDb(join(dir, 'data.db'))).toThrow(/newer version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('undoes an upgrade that did not finish, or that would orphan rows', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p(id)); INSERT INTO p VALUES (1); INSERT INTO c VALUES (1)');
    const halfway = () => {
      db.exec('ALTER TABLE c ADD COLUMN extra TEXT');
      throw new Error('disk full');
    };
    expect(() => bringUp(db, 1, halfway)).toThrow('disk full');
    expect(() => bringUp(db, 1, () => void db.exec('DELETE FROM p'))).toThrow(/without their parent/);
    expect(db.prepare('SELECT * FROM c').all()).toEqual([{ p: 1 }]);
    expect(db.prepare('SELECT * FROM p').all()).toEqual([{ id: 1 }]);
    expect(db.pragma('user_version', { simple: true })).toBe(0);
  });
});
