import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { runSyncJobs } from './sync.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'WEBHOOK_SECRET', value: config.webhookSecret },
  { name: 'INTEGRATION_ENCRYPTION_KEY', value: process.env.INTEGRATION_ENCRYPTION_KEY ?? '0'.repeat(64) },
  ...(config.browser ? [{ name: 'PLATFORM_SERVICE_TOKEN', value: config.browser.token }] : []),
]); // throws fast if INTEGRATION_ENCRYPTION_KEY is malformed
// What people read from here is written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) seed(db, config.encryptionKey);

const app = createApp({
  db,
  auth: config.auth,
  encryptionKey: config.encryptionKey,
  webhookSecret: config.webhookSecret,
  webhookSecrets: config.webhookSecrets,
  oauth: config.oauth,
  selfBaseUrl: config.selfBaseUrl,
  egress: config.egress,
  mailLimits: config.mailLimits,
  gatewayReturnOrigins: config.gatewayReturnOrigins,
  browser: config.browser,
  hardening: hardeningFromEnv(), logRequests: true,
});

const server = app.listen(config.port, () => {
  console.log(`[ps-05] integration hub API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-05] WARNING: using default credentials/secret — set real ones in production');
  }
  if (config.encryptionKey.equals(Buffer.alloc(32))) {
    console.warn('[ps-05] WARNING: using the all-zero default INTEGRATION_ENCRYPTION_KEY — set a real one');
  }

  if (config.tickIntervalMs > 0) {
    // Optional internal ticker: run due sync jobs on a timer so no external
    // cron is needed. POST /api/tick still works either way.
    const timer = setInterval(() => {
      try {
        runSyncJobs(db, undefined, Date.now());
      } catch (err) {
        console.error('[ps-05] tick error', err);
      }
    }, config.tickIntervalMs);
    timer.unref?.();
    console.log(`[ps-05] internal ticker every ${config.tickIntervalMs}ms`);
  } else {
    console.log('[ps-05] note: sync jobs only run while POST /api/tick is called (or a real cron drives it)');
  }
});
stopCleanly(server, db);
