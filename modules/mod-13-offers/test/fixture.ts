import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig, SessionCheck } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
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

const seller: SellerConfig = {
  name: '0815software GmbH',
  addressLines: ['Beispielgasse 8/15', '1010 Wien', 'Austria'],
  vatId: 'ATU00000000',
  email: 'offers@0815software.example.at',
};

/** An offer needs a seller to print and a public URL to link to. */
export function buildApp(options: HandoffAppOptions): Express {
  return createApp({ ...options, seller, publicBaseUrl: 'http://localhost:3013' });
}

/** The demo data; this module keeps nothing beside the database. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  seed(db);
}

/** Whose key test/mcp.test.ts calls each tool's example with — anyone: offers are the same for everybody. */
export const mcpActor = 'boss@example';

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, _workDir: string, audit: (event: unknown) => void): Express {
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, seller, publicBaseUrl: 'http://localhost:3013', serviceToken, platform: { ...noopPlatform, audit: async (event) => void audit(event) } });
}
