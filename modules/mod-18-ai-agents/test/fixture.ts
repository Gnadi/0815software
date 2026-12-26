import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import { seed } from '../server/seed.js';
import { executionsOf } from '../server/agents.js';
import { createRunner, queueRun } from '../server/runs.js';
import { demoGateway } from '../server/ai.js';
import { shareReport } from '../server/reports.js';
import type { PeerTokens } from '../server/peer-callers.js';
import { connectorSchema } from '../server/connectors.js';
import { noopPlatform } from '../server/platform.js';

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

/**
 * The demo agents plus one finished run on the demo model, its report shared
 * with everyone — so an upgrade carries runs, steps and reports, and the MCP
 * examples (report 1) have something to read. This module keeps nothing
 * beside the database.
 */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
  const [first] = executionsOf(db, 'admin');
  if (!first) return;
  const run = queueRun(db, first.id, 'manual', null, 'admin')!;
  await createRunner({ db, gateway: demoGateway }).drain();
  const report = db.prepare('SELECT id FROM reports WHERE run_id = ?').get(run.id) as { id: number } | undefined;
  if (report) shareReport(db, report.id, { visibility: 'all' }, 'admin');
}

/** Whose key test/mcp.test.ts calls each tool's example with — anyone: the seeded report is shared with everyone. */
export const mcpActor = 'boss@example';

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, _workDir: string, audit: (event: unknown) => void): Express {
  connectorSchema(db); // there as soon as the module may read others
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, serviceToken, platform: { ...noopPlatform, audit: async (event) => void audit(event) } });
}
