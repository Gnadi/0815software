import type Database from 'better-sqlite3';
import { seed } from '../server/seed.js';

/**
 * What the copy-in suites need to know about THIS module, and nothing else.
 *
 * `test/handoff.test.ts` and `test/upgrade.test.ts` are byte-identical in every
 * module that carries them (deploy/test/new-module.test.ts holds them to it);
 * what genuinely differs — the options this module's app cannot be built
 * without, and how to fill its database with real rows — lives here instead.
 */

/** The demo data; this module keeps nothing beside the database. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
}
