import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { ensureMailChannel, seed } from './seed.js';
import { tick } from './queue.js';
import { notifyTick } from './notify.js';
import { buildResolver } from './providers/registry.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'VAPID_PRIVATE_KEY', value: process.env.VAPID_PRIVATE_KEY },
]);
// Notifications, briefings and mails are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
// Otherwise just the channel the modules' mail goes through.
if (demoDataFromEnv()) seed(db, { from: config.mailFrom ?? undefined });
else ensureMailChannel(db, { from: config.mailFrom ?? undefined });

const app = createApp({ db, auth: config.auth, resendApiKey: config.resendApiKey, smtp: config.smtp, mailFrom: config.mailFrom, twilio: config.twilio, retentionDays: config.retentionDays, egress: config.egress, hardening: hardeningFromEnv(), logRequests: true, vapid: config.vapid, pushAllowedHosts: config.pushAllowedHosts });

const server = app.listen(config.port, () => {
  console.log(`[ps-03] notification hub API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-03] WARNING: using default credentials/secret — set real ones in production');
  }
  if (!config.vapid) {
    console.log('[ps-03] note: VAPID_PRIVATE_KEY unset — no push; person notifications go by mail and digest');
  }
  if (config.smtp) {
    console.log(`[ps-03] email goes through ${config.smtp.host}:${config.smtp.port} (${config.smtp.security}) as ${config.smtp.from}`);
  } else if (!config.resendApiKey) {
    console.log('[ps-03] note: neither SMTP_HOST nor RESEND_API_KEY set — email channels degrade to the console provider');
  }

  if (config.tickIntervalMs > 0) {
    // Optional internal ticker: drain the delivery queue on a timer so no
    // external cron is needed. POST /api/tick still works either way.
    const resolve = buildResolver({ resendApiKey: config.resendApiKey, smtp: config.smtp, mailFrom: config.mailFrom, twilio: config.twilio, egress: config.egress });
    const timer = setInterval(() => {
      // Two jobs, not one: whatever happens to people's notifications, the
      // queued mail still goes out.
      notifyTick(db, { vapid: config.vapid }, Date.now())
        .catch((err) => console.error('[ps-03] notification tick error', err))
        .then(() => tick(db, resolve, Date.now(), config.retentionDays, { egress: config.egress }))
        .catch((err) => console.error('[ps-03] tick error', err));
    }, config.tickIntervalMs);
    timer.unref?.();
    console.log(`[ps-03] internal ticker every ${config.tickIntervalMs}ms`);
  } else {
    console.log('[ps-03] note: queued messages only send while POST /api/tick is called (or a real cron drives it)');
  }
});
stopCleanly(server, db);
