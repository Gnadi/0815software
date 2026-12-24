import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { settleProcessing, syncOpen } from './payments.js';
import { defaultFetch } from './providers/index.js';
import { stripeProvider } from './providers/stripe.js';
import { withRetry } from './retry-fetch.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'WEBHOOK_SECRET', value: config.webhookSecret },
]);
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) await seed(db);

const app = createApp({
  db,
  auth: config.auth,
  webhookSecret: config.webhookSecret,
  webhookSecrets: config.webhookSecrets,
  stripeSecretKey: config.stripeSecretKey,
  checkoutReturnUrl: config.checkoutReturnUrl,
  hardening: hardeningFromEnv(), logRequests: true,
});

const server = app.listen(config.port, () => {
  console.log(`[ps-08] payments API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-08] WARNING: using default credentials/secret — set real ones in production');
  }
  if (!config.stripeSecretKey) {
    // Everything looks paid and nothing is: worth a warning wherever it is not a demo.
    const say = process.env.NODE_ENV === 'production' ? console.warn : console.log;
    say('[ps-08] STRIPE_SECRET_KEY unset — payments run on the MOCK provider: they settle by themselves and NO MONEY MOVES');
  } else if (!config.webhookSecrets.stripe) {
    console.warn('[ps-08] WEBHOOK_SECRET_STRIPE unset — no Stripe webhook can be verified; payments are noticed only when POST /api/tick asks Stripe');
  }

  if (config.tickIntervalMs > 0) {
    // Optional internal ticker: settle mock processing intents and ask Stripe
    // about open ones on a timer, so no external cron is needed. POST
    // /api/tick still works either way.
    const stripe = config.stripeSecretKey ? stripeProvider(config.stripeSecretKey, withRetry(defaultFetch)) : null;
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void (async () => {
        settleProcessing(db, Date.now());
        if (stripe) await syncOpen(db, stripe, Date.now());
      })()
        .catch((err) => console.error('[ps-08] tick error', err))
        .finally(() => {
          running = false;
        });
    }, config.tickIntervalMs);
    timer.unref?.();
    console.log(`[ps-08] internal ticker every ${config.tickIntervalMs}ms`);
  } else {
    console.log('[ps-08] note: mock intents settle, and Stripe is asked about open ones, only while POST /api/tick is called');
  }
});
stopCleanly(server, db);
