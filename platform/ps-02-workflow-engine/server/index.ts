import { createApp } from './app.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { seed } from './seed.js';
import { pruneEnded } from './retention.js';
import { runSchedules } from './scheduler.js';
import { dispatch } from './webhooks.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
]);
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) seed(db);

const app = createApp({ db, auth: config.auth, egress: config.egress, retentionDays: config.retentionDays, hardening: hardeningFromEnv(), logRequests: true });

const server = app.listen(config.port, () => {
  console.log(`[ps-02] workflow engine API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-02] WARNING: using default credentials/secret — set real ones in production');
  }

  if (config.tickIntervalMs > 0) {
    // Optional internal ticker: drive the scheduler + delivery queue on a
    // timer so no external cron is needed. POST /api/tick still works for
    // tests and cron-driven deployments.
    const timer = setInterval(() => {
      try {
        runSchedules(db, Date.now());
        pruneEnded(db, config.retentionDays);
      } catch (err) {
        console.error('[ps-02] schedule error', err);
      }
      // A rejected dispatch must be handled here: an unhandled rejection would
      // take the whole service down on a transient delivery failure.
      dispatch(db, undefined, Date.now(), { egress: config.egress }).catch((err) =>
        console.error('[ps-02] dispatch error', err),
      );
    }, config.tickIntervalMs);
    timer.unref?.();
    console.log(`[ps-02] internal ticker every ${config.tickIntervalMs}ms`);
  } else {
    console.log('[ps-02] note: schedules only advance while POST /api/tick is called (or a real cron drives it)');
  }
});
stopCleanly(server, db);
