import { startLinking } from './party-backfill.js';
import { repairPartyLinks } from './party-links.js';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { applySeller, startSellerRefresh } from './seller.js';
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
import { watchOffers } from './inbox-rules.js';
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

// The seller letterhead: PS-11's `self` party is the authority when configured,
// the SELLER_* env is the fallback. Applied before the first request, then
// refreshed periodically so changing it in PS-11 does not need a restart.
// config.seller is mutated in place — createApp captures it and the PDF reads
// its fields at render time.
const usingPlatformSeller = await applySeller(config.seller, () => platform.fetchSelf());
startSellerRefresh(config.seller, () => platform.fetchSelf(), config.sellerRefreshMs);

const app = createApp({
  mcpAllowed: config.mcpAllowed,
  db,
  hardening: hardeningFromEnv(),
  auth: config.auth,
  seller: config.seller,
  publicBaseUrl: config.publicBaseUrl,
  staticDir,
  platform,
  verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession: buildSessionCheck(config.sso, config.platform.serviceToken),
  loginMode: loginModeOf(config.sso),
  serviceToken: config.peerCallers,
  shellOrigins: config.shellOrigins,
});


// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchOffers);

// Links an older version made to the wrong company (server/party-links.ts).
void repairPartyLinks(
  db,
  async () => (await platform.masterCustomers?.()) ?? null,
  (c) => platform.resolveParty({ name: c.name, contactPerson: c.contact_person, email: c.email, vatId: c.vat_id, addressLines: (c.address ?? '').split('\n').filter((l) => l.trim() !== ''), localId: c.id }),
).then(
  (ids) => {
    if (ids.length > 0) console.warn(`[mod-13] ${ids.length} customer(s) were linked to another company in PS-11 and are linked anew: ${ids.join(', ')} — check documents already sent to them`);
  },
  (err: unknown) => console.warn('[mod-13] checking the PS-11 links failed:', err),
);

// Customers PS-11 has not heard of: entered while it was away, or before it was there.
if (config.platform.customersUrl) {
  startLinking<{ id: number; name: string; contact_person: string | null; email: string | null; vat_id: string | null; address: string | null }>(db, 'customers', (c) =>
    platform.resolveParty({ name: c.name, contactPerson: c.contact_person, email: c.email, vatId: c.vat_id, addressLines: (c.address ?? '').split('\n').filter((l) => l.trim() !== ''), localId: c.id }),
  );
}

const server = app.listen(config.port, () => {
  console.log(`[mod-13] offers API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-13] serving client from ${staticDir}`);
  console.log(
    usingPlatformSeller
      ? `[mod-13] seller letterhead from PS-11 Customers: ${config.seller.name}`
      : `[mod-13] seller letterhead from SELLER_* env: ${config.seller.name}`,
  );
  if (config.auth.password === 'admin') {
    console.warn('[mod-13] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
