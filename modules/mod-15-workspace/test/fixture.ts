import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { createPeerClient } from '../server/peers.js';
import { createModuleSessions } from '../server/sessions.js';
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
}

/** The Workspace reads its peers; here it has none, and none of them answers. */
export function buildApp(options: HandoffAppOptions): Express {
  const peers = createPeerClient({ peers: {}, serviceToken: options.serviceToken ?? 'unused', timeoutMs: 200, fetch: async () => new Response('{}') });
  return createApp({ ...options, peers, sessions: createModuleSessions(peers) });
}

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, _workDir: string, audit: (event: unknown) => void): Express {
  const peers = createPeerClient({ peers: {}, serviceToken: 'unused', timeoutMs: 200, fetch: async () => new Response('{}') });
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, peers, sessions: createModuleSessions(peers), serviceToken, platform: { ...noopPlatform, audit: async (event) => void audit(event) } });
}

/** This module loads no demo data; one person's board stands in for it. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  const { lastInsertRowid } = db.prepare("INSERT INTO boards (owner, name, created_at) VALUES ('ada@example.org', 'My day', '2026-01-02T08:00:00.000Z')").run();
  db.prepare("INSERT INTO preferences (owner, active_board) VALUES ('ada@example.org', ?)").run(lastInsertRowid);
}
