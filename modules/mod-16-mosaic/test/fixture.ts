import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { createPeerClient } from '../server/peers.js';

/** What the copy-in test/access-levels.test.ts needs to know about THIS module: how its app is built, here without peers. */
export function buildApp({ db, auth, serviceToken }: { db: Database.Database; auth: AuthConfig; serviceToken?: string; shellOrigins?: string[] }): Express {
  const peers = createPeerClient({ peers: {}, serviceToken: serviceToken ?? 'unused', timeoutMs: 200, fetch: async () => new Response('{}') });
  return createApp({ db, auth, peers });
}
