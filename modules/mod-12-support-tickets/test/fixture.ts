import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import { seed } from '../server/seed.js';

/**
 * What the copy-in suites need to know about THIS module, and nothing else.
 *
 * `test/handoff.test.ts` and `test/upgrade.test.ts` are byte-identical in every
 * module that carries them (deploy/test/new-module.test.ts holds them to it);
 * what genuinely differs — the options this module's app cannot be built
 * without, and how to fill its database with real rows — lives here instead.
 */

/** What the handoff suite varies; everything else is this module's default. */
export interface HandoffAppOptions {
  db: Database.Database;
  auth: AuthConfig;
  serviceToken?: string;
  shellOrigins?: string[];
  /** The MCP suite (test/mcp.test.ts): the operator's brake, and a stand-in for PS-01. */
  mcpAllowed?: boolean;
  checkSession?: SessionCheck | null;
}

/** Email intake has a secret of its own; the handoff suite never presents it. */
export function buildApp(options: HandoffAppOptions): Express {
  return createApp({ ...options, auth: { ...options.auth, intakeSecret: 'test-intake-secret' } });
}

/** The demo data; this module keeps nothing beside the database. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
}

/** Whose key test/mcp.test.ts calls each tool's example with — anyone: tickets are the same for everybody. */
export const mcpActor = 'boss@example';
