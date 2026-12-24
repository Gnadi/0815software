import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import type { CopyRemover } from './file-copies.js';
import type { MailboxPoller } from './mailbox.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { buildLoginVerifier, buildSessionCheck, loginModeOf } from './sso.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchTickets } from './inbox-rules.js';
import { MODULE_SLUG } from './access.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'INTAKE_SECRET', value: config.auth.intakeSecret },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// First start on an empty database: load the example data so the app is
// usable immediately. A database with existing data is never touched.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoDataFromEnv()) seed(db);

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const app = createApp({
  mcpAllowed: config.mcpAllowed, db, hardening: hardeningFromEnv(), auth: config.auth, staticDir, platform: buildPlatform(config.platform), verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession: buildSessionCheck(config.sso, config.platform.serviceToken), loginMode: loginModeOf(config.sso), serviceToken: config.peerCallers, shellOrigins: config.shellOrigins, attachmentLimits: config.attachments, publicBaseUrl: config.publicBaseUrl });


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchTickets);

const server = app.listen(config.port, () => {
  // Reads the mailbox while the server runs, once it is switched on in the
  // settings — and only with PS-05 wired; there is no external cron.
  (app.locals.mailboxPoller as MailboxPoller).start();
  // Copies in PS-06 an erasure could not delete at once.
  (app.locals.copyRemover as CopyRemover).start();
  console.log(`[mod-12] support ticket system API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-12] serving client from ${staticDir}`);
  if (config.auth.password === 'agent') {
    console.warn('[mod-12] WARNING: using default credentials (agent/agent) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
  if (config.auth.intakeSecret === 'dev-intake-secret') {
    console.warn('[mod-12] WARNING: using the default intake secret — set INTAKE_SECRET before wiring a real mailbox');
  }
});
stopCleanly(server, db);
