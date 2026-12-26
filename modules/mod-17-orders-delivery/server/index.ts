import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { buildLoginVerifier, buildSessionCheck, loginModeOf } from './sso.js';
import { setBusinessTimeZone } from './business-date.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { startReleaseRetry } from './stock.js';
import { seed } from './seed.js';
import { PlatformSeller } from './seller.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchOrders } from './inbox-rules.js';
import { MODULE_SLUG } from './access.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Before anything reads today's date, the seed included.
setBusinessTimeZone(config.businessTimeZone);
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

const platform = buildPlatform(config.platform);

// The letterhead's PS-11 layer, read before the first request and then kept
// current. Standalone (no CUSTOMERS_URL) fetchSelf answers null without a call.
const platformSeller = new PlatformSeller();
const usingPlatformSeller = await platformSeller.refresh(() => platform.fetchSelf());
platformSeller.start(() => platform.fetchSelf(), config.sellerRefreshMs);

const app = createApp({ mcpAllowed: config.mcpAllowed, db, hardening: hardeningFromEnv(), auth: config.auth, staticDir, platform, seller: config.seller, platformSeller, verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession: buildSessionCheck(config.sso, config.platform.serviceToken), loginMode: loginModeOf(config.sso), serviceToken: config.peerCallers, shellOrigins: config.shellOrigins });


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchOrders);
startReleaseRetry(db, platform);

const server = app.listen(config.port, () => {
  console.log(`[mod-17] orders & delivery notes API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-17] serving client from ${staticDir}`);
  console.log(usingPlatformSeller ? '[mod-17] letterhead from PS-11 Customers (Settings override it)' : '[mod-17] letterhead from SELLER_* env (Settings override it)');
  if (config.auth.password === 'admin') {
    console.warn('[mod-17] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
