import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Express } from 'express';
import { afterAll } from 'vitest';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import { seedMeta, seedSourceDb } from '../server/seed.js';
import type { PeerTokens } from '../server/peer-callers.js';
import { noopPlatform } from '../server/platform.js';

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
export function buildApp(options: { db: Database.Database; auth: AuthConfig; serviceToken?: string; shellOrigins?: string[]; mcpAllowed?: boolean; checkSession?: SessionCheck | null }): Express {
  // A file: report queries open it in a process of their own (server/query-process.ts).
  const dir = mkdtempSync(join(tmpdir(), 'mod08-fixture-'));
  dirs.push(dir);
  const sourceDb = new Database(join(dir, 'source.db'));
  seedSourceDb(sourceDb);
  return createApp({ ...options, sourceDb, exportsDir: '/nonexistent' });
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Whose key test/mcp.test.ts calls each tool's example with. */
export const mcpActor = 'boss@example';

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, workDir: string, audit: (event: unknown) => void): Express {
  const sourceDb = new Database(':memory:');
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, serviceToken, sourceDb, exportsDir: join(workDir, 'exports'), platform: { ...noopPlatform, audit: async (event) => void audit(event) } });
}
