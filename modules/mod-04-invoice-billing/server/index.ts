import { startLinking } from './party-backfill.js';
import { repairPartyLinks } from './party-links.js';
import { MODULE_ID } from './transfer-import.js';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { refreshSellerSource, startSellerSourceRefresh } from './seller.js';
import { SellerSource } from './seller-settings.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { buildLoginVerifier, buildSessionCheck, loginModeOf } from './sso.js';
import { setBusinessTimeZone } from './business-date.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchInvoicing } from './inbox-rules.js';
import { MODULE_SLUG } from './access.js';
import { startOnlinePaymentPolling } from './online-payments.js';
import { startSourceReports } from './source-reports.js';
import { startArchive } from './document-archive.js';
import { startIncomingRetention, type BillMailboxPoller } from './bill-mailbox.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Before the database: the report views count overdue days in this zone.
setBusinessTimeZone(config.businessTimeZone);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

const platform = buildPlatform(config.platform);

// The seller letterhead: PS-11's `self` party is the authority when configured,
// the SELLER_* env is the fallback. Applied before the first request so no
// invoice is rendered with a stale letterhead, then refreshed periodically so
// changing it in PS-11 does not need a restart. config.seller is mutated in
// place — createApp captures it and the PDF reads its fields at render time.
//
// On top of both sits what the admin maintains on the Settings screen
// (server/seller-settings.ts); createApp loads it from the database.
const sellerSource = new SellerSource(config.seller, config.platform.customersUrl !== undefined);
const usingPlatformSeller = await refreshSellerSource(sellerSource, () => platform.fetchSelf());
startSellerSourceRefresh(sellerSource, () => platform.fetchSelf(), config.sellerRefreshMs);

const app = createApp({
  mcpAllowed: config.mcpAllowed,
  readingTimeoutSeconds: config.platform.readingTimeoutSeconds,
  db,
  hardening: hardeningFromEnv(),
  auth: config.auth,
  seller: config.seller,
  sellerSource,
  staticDir,
  platform,
  bankingConfigured: config.platform.bankingUrl !== undefined,
  verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession: buildSessionCheck(config.sso, config.platform.serviceToken),
  loginMode: loginModeOf(config.sso),
  serviceToken: config.peerCallers,
  shellOrigins: config.shellOrigins,
  austrianRemittance: config.austrianRemittance,
});

// First start on an empty database: load the example data so the app is
// usable immediately. A database with existing data is never touched. After
// the seller is resolved (Settings, PS-11, env), because the seeded invoices
// freeze it like any issued invoice does.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoDataFromEnv()) seed(db, config.seller);


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchInvoicing);

// PS-08 payments that settle after the request that started them are
// followed up here — only with PAYMENTS_URL set; otherwise nothing runs.
if (config.platform.paymentsUrl !== undefined) startOnlinePaymentPolling(db, platform);

// Tell MOD-13 and MOD-17 what was billed, again until they have taken it.
if (config.platform.offersUrl !== undefined || config.platform.ordersUrl !== undefined) startSourceReports(db, platform);

// Every issued document has its second copy in PS-06 — what it missed, too.
if (config.platform.filesUrl !== undefined) startArchive(db, platform, config.seller);

// The mailbox suppliers write to, once it is switched on in Settings — and only
// with PS-05 wired. What came in earlier is deleted in time either way.
(app.locals.billMailbox as BillMailboxPoller).start();
startIncomingRetention(db);

// Links an older version made to the wrong company (server/party-links.ts).
void repairPartyLinks(
  db,
  async () => (await platform.masterCustomers?.()) ?? null,
  (c) => platform.resolveParty({ name: c.name, email: c.email, vatId: c.vat_id, addressLines: (c.address ?? '').split('\n').filter((l) => l.trim() !== ''), source: MODULE_ID, externalId: String(c.id) }),
).then(
  (ids) => {
    if (ids.length > 0) console.warn(`[mod-04] ${ids.length} customer(s) were linked to another company in PS-11 and are linked anew: ${ids.join(', ')} — check documents already sent to them`);
  },
  (err: unknown) => console.warn('[mod-04] checking the PS-11 links failed:', err),
);

// Customers PS-11 has not heard of: entered while it was away, or before it was there.
if (config.platform.customersUrl) {
  startLinking<{ id: number; name: string; email: string | null; vat_id: string | null; address: string | null }>(db, 'customers', (c) =>
    platform.resolveParty({ name: c.name, email: c.email, vatId: c.vat_id, addressLines: (c.address ?? '').split('\n').filter((l) => l.trim() !== ''), source: MODULE_ID, externalId: String(c.id) }),
  );
}

const server = app.listen(config.port, () => {
  console.log(`[mod-04] invoice & billing API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-04] serving client from ${staticDir}`);
  console.log(
    usingPlatformSeller
      ? `[mod-04] seller letterhead from PS-11 Customers + Settings: ${config.seller.name}`
      : `[mod-04] seller letterhead from Settings / SELLER_* env: ${config.seller.name}`,
  );
  console.log(
    config.platform.bankingUrl === undefined
      ? '[mod-04] note: BANKING_URL unset — payment runs are downloaded and uploaded by hand'
      : `[mod-04] payment runs can be sent to the bank via PS-12 at ${config.platform.bankingUrl}` +
          ` (connection "${config.platform.bankConnection ?? 'main'}")`,
  );
  if (config.auth.password === 'admin') {
    console.warn('[mod-04] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
