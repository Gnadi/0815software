import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { chromiumEngine } from './chromium.js';
import type { Sessions } from './sessions.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
]);
// What people read from here is written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

let sessions: Sessions | null = null;
const app = createApp({
  db,
  auth: config.auth,
  hardening: hardeningFromEnv(),
  logRequests: true,
  engine: chromiumEngine({ executablePath: config.chromiumPath, containerIsSandbox: config.containerIsSandbox }),
  maxSessions: config.maxSessions,
  previewOrigins: config.previewOrigins,
  maxMinutes: config.maxMinutes,
  retentionDays: config.retentionDays,
  onSessions: (s) => (sessions = s),
});

// A browser left open past its time costs memory the rest of the stack needs.
setInterval(() => void sessions?.sweep().catch((err) => console.error('[ps-13] sweep failed', err)), 30_000).unref();
// Old history goes once an hour (and at start): it need not be to the minute.
const prune = () => {
  try {
    sessions?.prune();
  } catch (err) {
    console.error('[ps-13] prune failed', err);
  }
};
prune();
setInterval(prune, 3_600_000).unref();

const server = app.listen(config.port, () => {
  console.log(`[ps-13] browser API on http://localhost:${config.port} (${config.maxSessions} browsers, ${config.maxMinutes} min each)`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-13] WARNING: using default credentials/secret — set real ones in production');
  }
});
stopCleanly(server, db, { onStop: () => sessions?.closeAll('the browser service stopped') });
