import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { createMirror, startMirror } from './mirror.js';
import { buildPlatform } from './platform.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { disableDemoAccounts, ensureFirstAdmin } from './accounts.js';
import { seed } from './seed.js';
import { refreshText } from './search.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchDocuments } from './inbox-rules.js';

const config = configFromEnv();
const demoData = demoDataFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.session.secret },
  { name: 'ADMIN_PASSWORD', value: config.firstAdmin?.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// First start on an empty database: load the demo data set so the app is
// usable immediately. A database with existing users is never touched.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoData) {
  await seed(db, config.storageDir);
} else if (process.env.NODE_ENV === 'production') {
  const closed = await disableDemoAccounts(db);
  if (closed.length > 0) {
    console.error(`[mod-09] disabled ${closed.length} example account(s) that still had the password from the README: ${closed.join(', ')}`);
  }
}
if (await ensureFirstAdmin(db, config.firstAdmin, process.env.NODE_ENV === 'production')) {
  console.log(`[mod-09] created the administrator "${config.firstAdmin!.username}" from ADMIN_PASSWORD — change the password after the first sign-in`);
}

// An installation from before full-text search, or after the readers
// improved: read the versions that have no (current) text yet. Synchronous on
// purpose — search answers from the first request rather than filling in.
const indexed = refreshText(db, config.storageDir);
if (indexed.damaged.length > 0) console.warn(`[mod-09] files that are not what was uploaded: ${indexed.damaged.join(', ')} — restore them from a backup, or upload the original again`);
if (indexed.read > 0 || indexed.missing > 0) {
  console.log(`[mod-09] read text of ${indexed.read} versions${indexed.missing ? `, ${indexed.missing} files missing` : ''}`);
}

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const platform = buildPlatform(config.platform);
const mirror = createMirror(db, config.storageDir, platform);
startMirror(mirror);

const app = createApp({
  db,
  hardening: hardeningFromEnv(),
  session: config.session,
  storageDir: config.storageDir,
  maxUploadBytes: config.maxUploadBytes,
  staticDir,
  platform,
  mirror,
  serviceToken: config.peerCallers,
  demoAccounts: demoData,
});


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: 'document-management',
  notificationUrl: config.platform.notificationUrl,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchDocuments);

const server = app.listen(config.port, () => {
  console.log(`[mod-09] document management API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-09] serving client from ${staticDir}`);
  if (config.session.secret === 'dev-secret-change-me') {
    console.warn('[mod-09] WARNING: using the default SESSION_SECRET — set a real one in production');
  }
});
stopCleanly(server, db);
