import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { buildLoginVerifier, buildSessionCheck, loginModeOf } from './sso.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { ensureEmptySourceDb, ensureSourceDb, seedMeta } from './seed.js';
import { startScheduler } from './scheduler.js';
import { openSourceDb } from './source-db.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchReports } from './inbox-rules.js';
import { MODULE_SLUG } from './access.js';

const config = configFromEnv();
const demoData = demoDataFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);

// The source database must exist. If SOURCE_DB_PATH was set explicitly to
// a missing file, refuse to start (don't silently invent data over it).
if (config.sourceDbExplicit && !existsSync(config.sourceDbPath)) {
  console.error(
    `[mod-08] SOURCE_DB_PATH points to a file that does not exist: ${config.sourceDbPath}\n` +
      `          Point it at an existing SQLite database, or unset it to use the built-in demo.`,
  );
  process.exit(1);
}

// Default (unset) source path: generate the demo database on first start. In
// production there is no source to invent — reports over made-up revenue would
// be believed — so it starts on an empty one and says what is missing.
if (!config.sourceDbExplicit) {
  if (demoData) ensureSourceDb(config.sourceDbPath);
  else ensureEmptySourceDb(config.sourceDbPath);
}

// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);
if (demoData) seedMeta(db, config.exportsDir); // first start only; existing metadata untouched

const sourceDb = openSourceDb(config.sourceDbPath);

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const app = createApp({ mcpAllowed: config.mcpAllowed, db, hardening: hardeningFromEnv(), sourceDb, sourceViewsOnly: config.sourceViewsOnly, auth: config.auth, exportsDir: config.exportsDir, exportRetentionDays: config.exportRetentionDays, staticDir, platform: buildPlatform(config.platform), verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession: buildSessionCheck(config.sso, config.platform.serviceToken), loginMode: loginModeOf(config.sso), serviceToken: config.peerCallers, shellOrigins: config.shellOrigins });

startScheduler(
  { db, sourceDb, exportsDir: config.exportsDir, exportRetentionDays: config.exportRetentionDays, sourceViewsOnly: config.sourceViewsOnly },
  config.schedulerTickSeconds,
);


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchReports);

const server = app.listen(config.port, () => {
  console.log(`[mod-08] reporting suite API on http://localhost:${config.port}`);
  console.log(`[mod-08] source db (read-only): ${config.sourceDbPath}`);
  if (config.sourceViewsOnly) {
    console.log('[mod-08] SOURCE_VIEWS_ONLY: reports may read only the source’s report_* views');
  }
  if (staticDir) console.log(`[mod-08] serving client from ${staticDir}`);
  if (config.auth.password === 'admin') {
    console.warn('[mod-08] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
