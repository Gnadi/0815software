import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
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

if (config.forward) startForwarding(db, workflowEmitter(config.forward));

app.listen(config.port, () => {
  console.log(`[ps-07] audit log API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-07] WARNING: using default credentials/secret — set real ones in production');
  }
});
