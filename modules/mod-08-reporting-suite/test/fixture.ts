import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import { seedMeta, seedSourceDb } from '../server/seed.js';

/**
 * What the copy-in suites need to know about THIS module, and nothing else.
 *
 * `test/handoff.test.ts` and `test/upgrade.test.ts` are byte-identical in every
 * module that carries them (deploy/test/new-module.test.ts holds them to it);
 * what genuinely differs — the options this module's app cannot be built
 * without, and how to fill its database with real rows — lives here instead.
 */

/** The demo data, with the exports it keeps beside the database under `workDir`. */
export async function seedForUpgrade(db: Database.Database, workDir: string): Promise<void> {
  seedMeta(db, join(workDir, 'exports'));
}

/**
 * The app the MCP suite (test/mcp.test.ts) talks to: a demo source database
 * beside it, as the reports read one.
 */
export function buildApp(options: { db: Database.Database; auth: AuthConfig; mcpAllowed?: boolean; checkSession?: SessionCheck | null }): Express {
  const sourceDb = new Database(':memory:');
  seedSourceDb(sourceDb);
  return createApp({ ...options, sourceDb, exportsDir: '/nonexistent' });
}

/** Whose key test/mcp.test.ts calls each tool's example with. */
export const mcpActor = 'boss@example';
