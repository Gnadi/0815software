import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { lockDemoCustomers, seed } from './seed.js';

const config = configFromEnv();
const demoData = demoDataFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.session.secret },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// First start on an empty database: load the demo data set so the portal
// is usable immediately. A database with existing customers is never touched.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoData) {
  await seed(db, config.documentsDir);
} else if (process.env.NODE_ENV === 'production') {
  const locked = await lockDemoCustomers(db);
  if (locked.length > 0) {
    console.error(`[mod-01] locked ${locked.length} example account(s) that still had the password from the README: ${locked.join(', ')}`);
  }
}

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const app = createApp({ db, hardening: hardeningFromEnv(), session: config.session, documentsDir: config.documentsDir, staticDir, platform: buildPlatform(config.platform), serviceToken: config.peerCallers, demoAccounts: demoData });

const server = app.listen(config.port, () => {
  console.log(`[mod-01] customer portal API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-01] serving client from ${staticDir}`);
  if (config.session.secret === 'dev-secret-change-me') {
    console.warn('[mod-01] WARNING: using the default SESSION_SECRET — set a real one in production');
  }
});
stopCleanly(server, db);
