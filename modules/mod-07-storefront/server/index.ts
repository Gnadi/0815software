import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { setBusinessTimeZone } from './business-date.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchShop } from './inbox-rules.js';
import { startOrderPaymentPolling } from './online-payments.js';
import { startMailer } from './mails.js';
import { currentSettings, missingSettings } from './shop-settings.js';
import { orderToken } from './tokens.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
setBusinessTimeZone(config.businessTimeZone);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// First start on an empty database: load the example data so the shop is
// browsable immediately. A database with existing data is never touched.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoDataFromEnv()) seed(db);

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const platform = buildPlatform(config.platform);
const app = createApp({ orderNotifyRecipients: config.orderNotifyRecipients, db, hardening: hardeningFromEnv(), auth: config.auth, staticDir, platform, publicBaseUrl: config.publicBaseUrl, serviceToken: config.peerCallers });

// PS-08 payments that settle after checkout are followed up here — only with
// PAYMENTS_URL set; otherwise nothing runs.
if (config.platform.paymentsUrl !== undefined) startOrderPaymentPolling(db, platform);

// Order confirmations and withdrawal receipts PS-03 has not taken yet — only
// with NOTIFICATION_URL set.
if (platform.sendMail) {
  startMailer(db, {
    platform,
    publicBaseUrl: config.publicBaseUrl,
    orderUrl: (ref) => `${config.publicBaseUrl}/order/${encodeURIComponent(ref)}?token=${encodeURIComponent(orderToken(config.auth.secret, ref))}`,
  });
}


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: 'storefront',
  notificationUrl: config.platform.notificationUrl,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, (database, who) => watchShop(database, who, config.orderNotifyRecipients));

const server = app.listen(config.port, () => {
  console.log(`[mod-07] storefront API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-07] serving client from ${staticDir}`);
  const missing = missingSettings(currentSettings(db).settings);
  if (missing.length > 0) console.warn(`[mod-07] WARNING: the shop's legal pages are incomplete (${missing.join(', ')}) — fill them in under Admin → Shop settings`);
  if (config.auth.password === 'admin') {
    console.warn('[mod-07] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
