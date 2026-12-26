import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { pruneAuthEvents } from './retention.js';
import { initialData } from './seed.js';
import { buildSecurityNotifier } from './security-notify.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { startLeaverPump, workflowLeaverEmitter } from './leavers.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.session.secret },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.notify?.serviceToken ?? config.leavers?.serviceToken },
]);
// What it tells people about their account is written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// The customer's organization and first owner from OWNER_*, created once;
// the demo tenants only where asked for (always in development). Production
// refuses an empty database with neither: see initialData.
await initialData(db, {
  firstOwner: config.firstOwner,
  demoData: config.demoData,
  production: process.env.NODE_ENV === 'production',
});

const app = createApp({
  db,
  session: config.session,
  oauth: config.oauth,
  selfBaseUrl: config.selfBaseUrl,
  allowMockIdp: config.allowMockIdp,
  throttle: config.throttle,
  redirectAllowlist: config.redirectAllowlist,
  autoProvisionOrgs: config.autoProvisionOrgs,
  hardening: hardeningFromEnv(), logRequests: true,
  securityNotify: buildSecurityNotifier(config.notify),
  recordLeavers: config.leavers !== null,
  callers: config.callers,
  authorizationServer: { resources: config.oauthResources },
});

const prune = () => {
  try {
    pruneAuthEvents(db, config.authEventRetentionDays);
  } catch (err) {
    console.error('[ps-01] pruning the sign-in log failed', err);
  }
};
prune();
setInterval(prune, 3_600_000).unref();

// Who left goes to PS-02 from the outbox; an outage there delays it, never the disabling.
if (config.leavers) startLeaverPump(db, workflowLeaverEmitter(config.leavers));

const server = app.listen(config.port, () => {
  console.log(`[ps-01] identity API on http://localhost:${config.port}`);
  if (config.session.secret === 'dev-secret-change-me') {
    console.warn('[ps-01] WARNING: using the default SESSION_SECRET — set a real one in production');
  }
  if (!config.notify) {
    console.log('[ps-01] note: NOTIFICATION_URL unset — no security notifications to people');
  }
  if (config.allowMockIdp) {
    console.warn(
      '[ps-01] WARNING: the offline mock IdP is enabled — an unconfigured OAuth provider issues sessions ' +
        'without any credential. Configure a provider and unset OAUTH_MOCK before exposing this.',
    );
  }
});
stopCleanly(server, db);
