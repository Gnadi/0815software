import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { createPeerClient } from '../server/peers.js';
import { createModuleSessions } from '../server/sessions.js';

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
