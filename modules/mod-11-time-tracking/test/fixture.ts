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

export function buildApp(options: HandoffAppOptions): Express {
  return createApp(options);
}

/** The demo data; this module keeps nothing beside the database. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
}

/** Whose key test/mcp.test.ts calls each tool's example with — an employee of the demo data: the tools show the caller’s own week and leave. */
export const mcpActor = 'anna@0815software.example';
