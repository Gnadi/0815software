import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { seed } from './seed.js';
import { buildSecurityNotifier } from './security-notify.js';
import { startLeaverPump, workflowLeaverEmitter } from './leavers.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.session.secret },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.notify?.serviceToken ?? config.leavers?.serviceToken },
]);
const db = openDb(config.databasePath);

// First start on an empty database: load the demo tenants so the service
// is usable immediately. A database with existing organizations is never
// touched.
await seed(db);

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

// Who left goes to PS-02 from the outbox; an outage there delays it, never the disabling.
if (config.leavers) startLeaverPump(db, workflowLeaverEmitter(config.leavers));

app.listen(config.port, () => {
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
