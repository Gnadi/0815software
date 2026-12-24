import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { createPeerClient } from '../server/peers.js';
import type { PeerTokens } from '../server/peer-callers.js';
import { noopPlatform } from '../server/platform.js';

/** What the copy-in test/access-levels.test.ts needs to know about THIS module: how its app is built, here without peers. */
export function buildApp({ db, auth, serviceToken }: { db: Database.Database; auth: AuthConfig; serviceToken?: string; shellOrigins?: string[] }): Express {
  const peers = createPeerClient({ peers: {}, serviceToken: serviceToken ?? 'unused', timeoutMs: 200, fetch: async () => new Response('{}') });
  return createApp({ db, auth, peers });
}

/** The app test/subject-export.test.ts asks; what it sends to PS-07 goes to `audit`. */
export function subjectApp(db: Database.Database, serviceToken: PeerTokens, _workDir: string, audit: (event: unknown) => void): Express {
  const peers = createPeerClient({ peers: {}, serviceToken: 'unused', timeoutMs: 200, fetch: async () => new Response('{}') });
  return createApp({ db, auth: { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false }, peers, serviceToken, platform: { ...noopPlatform, audit: async (event) => void audit(event) } });
}

/** This module loads no demo data; one person's board stands in for it. */
export async function seedForUpgrade(db: Database.Database, _workDir: string): Promise<void> {
  const { lastInsertRowid } = db.prepare("INSERT INTO boards (owner, name, created_at) VALUES ('ada@example.org', 'My day', '2026-01-02T08:00:00.000Z')").run();
  db.prepare("INSERT INTO preferences (owner, active_board) VALUES ('ada@example.org', ?)").run(lastInsertRowid);
}
