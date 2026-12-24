import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'SIGNING_SECRET', value: config.signingSecret },
]);
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) seed(db);

const app = createApp({
  db,
  auth: config.auth,
  signingSecret: config.signingSecret,
  maxObjectBytes: config.maxObjectBytes,
  hardening: hardeningFromEnv(), logRequests: true,
});

const server = app.listen(config.port, () => {
  console.log(`[ps-06] file storage API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-06] WARNING: using default credentials/secret — set real ones in production');
  }
});
stopCleanly(server, db);
