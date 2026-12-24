import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
]);
const db = openDb(config.databasePath);

// In production too: numbering formats, not example rows — no number is taken.
seed(db);

const app = createApp({ db, auth: config.auth, hardening: hardeningFromEnv(), logRequests: true });

const server = app.listen(config.port, () => {
  console.log(`[ps-10] number API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-10] WARNING: using default credentials/secret — set real ones in production');
  }
});
stopCleanly(server, db);
