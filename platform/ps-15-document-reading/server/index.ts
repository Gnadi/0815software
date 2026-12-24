import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { openDb, pruneReadings } from './db.js';
import { stopCleanly } from './shutdown.js';
import { aiPlatform } from './ai.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
]);
// What people read from here is written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);
const ai = config.aiUrl ? aiPlatform(config.aiUrl, config.aiToken, config.aiTimeoutMs) : null;

const app = createApp({
  db,
  auth: config.auth,
  ai,
  aiTimeoutMs: config.aiTimeoutMs,
  hardening: hardeningFromEnv(),
  logRequests: true,
});

const prune = () => {
  try {
    pruneReadings(db, config.retentionDays, Date.now());
  } catch (err) {
    console.error('[ps-15] prune failed', err);
  }
};
prune();
setInterval(prune, 3_600_000).unref();

const server = app.listen(config.port, () => {
  console.log(`[ps-15] document reading API on http://localhost:${config.port} (${ai ? `models through ${config.aiUrl}` : 'no AI platform: e-invoices and labelled text only'})`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-15] WARNING: using default credentials/secret — set real ones in production');
  }
});
stopCleanly(server, db);
