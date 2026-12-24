import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { PeerTokens } from '../server/peer-callers.js';
import { seed } from '../server/seed.js';

/**
 * What the copy-in suites need to know about THIS module, and nothing else.
 *
 * `test/handoff.test.ts` and `test/upgrade.test.ts` are byte-identical in every
 * module that carries them (deploy/test/new-module.test.ts holds them to it);
 * what genuinely differs — the options this module's app cannot be built
 * without, and how to fill its database with real rows — lives here instead.
 */

/** The demo data, with the files it keeps beside the database under `workDir`. */
export async function seedForUpgrade(db: Database.Database, workDir: string): Promise<void> {
  await seed(db, join(workDir, 'documents'));
}

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, workDir: string, audit: (event: unknown) => void): Express {
  return createApp({ db, session: { secret: 'test-secret', ttlHours: 1, secureCookie: false }, documentsDir: join(workDir, 'documents'), serviceToken, platform: { audit: async (event) => audit(event) } });
}
