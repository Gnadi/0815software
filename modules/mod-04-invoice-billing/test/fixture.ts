import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import { seed } from '../server/seed.js';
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

const seller = {
  name: 'Beispiel GmbH',
  addressLines: ['Ring 1', '1010 Wien'],
  vatId: 'ATU00000000',
  iban: 'AT611904300234573201',
  bic: 'BKAUATWW',
  email: 'office@example.at',
};

/** An invoice needs a seller to print. */
export function buildApp(options: HandoffAppOptions): Express {
  return createApp({ ...options, seller });
}

/** The demo data; this module keeps nothing beside the database. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
}

/** Whose key test/mcp.test.ts calls each tool's example with — anyone: invoices are the same for everybody. */
export const mcpActor = 'boss@example';

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, _workDir: string, audit: (event: unknown) => void): Express {
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, seller, serviceToken, platform: { ...noopPlatform, mcpEvent: async (event) => void audit(event) } });
}
