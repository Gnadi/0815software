import { createApp } from './app.js';
import { pruneForRetention } from './audit.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { startForwarding, workflowEmitter } from './forward.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.forward?.serviceToken },
]);
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) seed(db);

const app = createApp({ db, auth: config.auth, hardening: hardeningFromEnv(), logRequests: true, retentionDays: config.retentionDays });

// RETENTION_DAYS is kept here, not only when somebody calls POST /api/rotate:
// nobody did, so a configured window had no effect.
if (config.retentionDays > 0) {
  const prune = () => {
    try {
      const { pruned } = pruneForRetention(db, config.retentionDays);
      if (pruned > 0) console.log(`[ps-07] pruned ${pruned} events past RETENTION_DAYS`);
    } catch (err) {
      console.error('[ps-07] prune failed', err);
    }
  };
  prune();
  setInterval(prune, 3_600_000).unref();
}

if (config.forward) startForwarding(db, workflowEmitter(config.forward));

const server = app.listen(config.port, () => {
  console.log(`[ps-07] audit log API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-07] WARNING: using default credentials/secret — set real ones in production');
  }
});
stopCleanly(server, db);
