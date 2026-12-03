import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  COOKIE_NAME,
  createToken,
  parseBearer,
  parseCookies,
  SERVICE_HEADER,
  sessionCookie,
  verifyIdentityToken,
  verifyToken,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  confirmIntent,
  createIntent,
  getByPublicId,
  getIntentRow,
  intentDetail,
  listIntents,
  listLedger,
  reconcileFailed,
  reconcileSucceeded,
  refundIntent,
  settleProcessing,
} from './payments.js';
import { mockProvider } from './providers/mock.js';
import { stripeProvider } from './providers/stripe.js';
import { defaultFetch, type FetchLike, type PaymentProvider } from './providers/index.js';
import { claimDelivery, storeWebhookEvent, verifyDelivery, webhookSecretFor, WEBHOOK_PROVIDERS } from './webhooks.js';
import { withRetry } from './retry-fetch.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  webhookSecret: string;
  /** Per-provider webhook secrets (`WEBHOOK_SECRET_<PROVIDER>`); see webhooks.ts. */
  webhookSecrets?: Record<string, string>;
  stripeSecretKey?: string | null;
  now?: () => number;
  fetchImpl?: FetchLike;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}
function idParam(req: Request): number | null {
  const raw = req.params.id as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}
function rawBodyOf(req: Request): string {
  return (req as Request & { rawBody?: string }).rawBody ?? '';
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, webhookSecret, now = Date.now } = opts;
  const fetchImpl = opts.fetchImpl ?? withRetry(defaultFetch);

  // Provider selection: the real Stripe adapter only when a key is configured,
  // otherwise the deterministic offline mock. A caller may still create an
  // intent with provider "mock" explicitly (e.g. for tests).
  const stripe: PaymentProvider | null = opts.stripeSecretKey ? stripeProvider(opts.stripeSecretKey, fetchImpl) : null;
  const defaultProvider = stripe ?? mockProvider;
  const providerFor = (name: string): PaymentProvider => (name === 'mock' ? mockProvider : defaultProvider);

  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-08', log: opts.logRequests === true }));
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );

  // A caller is the admin (session) or a module (service token), with the
  // A caller is the admin (session), a PS-01 principal through the identity
  // seam, or a machine whose own token was granted the route's scope. A
  // presented service token decides the request on its own: a known caller
  // asking outside its grant gets 403, an unknown token 401 — never a retry as
  // somebody else. The admitted machine is `res.locals.caller`.
  const requireCaller =
    (scope: string) =>
    (req: Request, res: Response, next: NextFunction): void => {
      const token = parseBearer(req.headers.authorization) ?? parseCookies(req.headers.cookie)[COOKIE_NAME];
      if (token && verifyToken(auth, token)) {
        next();
        return;
      }
      if (req.headers[SERVICE_HEADER] !== undefined) {
        const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
        if (!admission.ok) {
          res.status(admission.status).json({ error: admission.error });
          return;
        }
        res.locals.caller = admission.caller;
        next();
        return;
      }
      if (token && auth.identityUrl) {
        const doFetch = opts.identityFetch ?? (globalThis.fetch as unknown as SeamFetch);
        void verifyIdentityToken(auth.identityUrl, token, doFetch)
          .then((ok) => (ok ? next() : res.status(401).json({ error: 'Authentication required' })))
          .catch(() => res.status(401).json({ error: 'Authentication required' }));
        return;
      }
      res.status(401).json({ error: 'Authentication required' });
    };

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Refused deliveries are counted, not stored: keeping each one let anyone
  // who could reach the URL write to this database.
  let webhooksRejected = 0;
  const gauges: Gauge[] = [
    {
      name: 'payments_webhooks_rejected',
      help: 'Inbound webhook deliveries refused since start (bad, stale or replayed signature); none are stored.',
      value: () => webhooksRejected,
    },
    {
      name: 'payments_processing_intents',
      help: 'Intents whose latest event is processing (stuck if persistently high).',
      value: () =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM payment_intents pi
               WHERE (SELECT type FROM intent_events e WHERE e.intent_id = pi.id ORDER BY e.id DESC LIMIT 1) = 'processing'`,
            )
            .get() as { n: number }
        ).n,
    },
  ];

  // Readiness: DB reachable and schema fully migrated (liveness is /api/health).
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      const pending = pendingCount(db, MIGRATIONS);
      if (pending > 0) {
        res.status(503).json({ ready: false, pending_migrations: pending });
        return;
      }
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  app.get('/api/metrics', (_req, res) => {
    res.type('text/plain').send(renderMetrics('ps-08', gauges));
  });
  app.post('/api/login', (req, res) => {
    const b = body(req);
    if (!checkCredentials(auth, b.username, b.password)) fail(401, 'Invalid username or password');
    const token = createToken(auth);
    res.setHeader('Set-Cookie', sessionCookie(auth, token));
    res.json({ token });
  });
  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  // Inbound PSP webhook — HMAC-verified, reconciled to the intent.
  app.post('/api/webhooks/:provider', (req, res) => {
    const provider = req.params.provider as string;
    if (!(WEBHOOK_PROVIDERS as readonly string[]).includes(provider)) fail(404, 'Unknown provider');
    const raw = rawBodyOf(req);
    // Both sign `${t}.${body}` as `t=…,v1=…`: Stripe in its own header, the
    // mock in X-Signature. Each with its own key (webhooks.ts).
    const header = req.headers[provider === 'stripe' ? 'stripe-signature' : 'x-signature'];
    const t = now();
    const verdict = verifyDelivery(
      webhookSecretFor(webhookSecret, provider, opts.webhookSecrets),
      raw,
      typeof header === 'string' ? header : undefined,
      t,
    );
    if (!verdict.ok) {
      webhooksRejected++;
      fail(403, verdict.reason === 'stale' ? 'Webhook timestamp is outside the tolerance window' : 'Invalid webhook signature');
    }
    if (!claimDelivery(db, provider, verdict, t)) {
      webhooksRejected++;
      fail(409, 'This webhook delivery was already received');
    }
    const b = body(req);
    const eventType = typeof b.type === 'string' ? b.type : null;
    const intentPublicId = typeof b.intent === 'string' ? b.intent : null;
    const id = storeWebhookEvent(db, { provider, eventType, intentPublicId, payload: raw, now: t });
    // A provider may only settle its OWN intents: the mock's key is not
    // Stripe's, and a delivery to one path must not move the other's money.
    const target = intentPublicId ? getByPublicId(db, intentPublicId) : undefined;
    if (target && target.provider !== provider) {
      res.status(409).json({ error: `Intent belongs to provider "${target.provider}", not "${provider}"`, id });
      return;
    }
    if (intentPublicId && eventType === 'payment.succeeded') reconcileSucceeded(db, intentPublicId, now());
    if (intentPublicId && eventType === 'payment.failed') reconcileFailed(db, intentPublicId, now());
    res.status(202).json({ id, signature_valid: true });
  });

  // ── Caller-gated ───────────────────────────────────────────────────
  app.post('/api/intents', requireCaller('intents'), (req, res, next) => {
    void (async () => {
      const b = body(req);
      const reference = reqText(b, 'reference', 200);
      const currency = typeof b.currency === 'string' ? b.currency : 'EUR';
      const amountMinor = Number(b.amount_minor);
      const provider = b.provider === 'mock' ? 'mock' : defaultProvider.name;
      const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
      const { row, created } = createIntent(db, { reference, amountMinor, currency, provider, idempotencyKey }, now());
      // Optionally confirm right away.
      if (b.confirm === true && created) await confirmIntent(db, providerFor(row.provider), row, now());
      res.status(created ? 201 : 200).json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.get('/api/intents', requireCaller('intents'), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json({ ...listIntents(db, { limit, offset }), limit, offset });
  });

  app.get('/api/intents/:id', requireCaller('intents'), (req, res) => {
    res.json(intentDetail(db, getIntentRow(db, idParam(req) ?? -1)));
  });

  app.post('/api/intents/:id/confirm', requireCaller('intents:confirm'), (req, res, next) => {
    void (async () => {
      const row = getIntentRow(db, idParam(req) ?? -1);
      await confirmIntent(db, providerFor(row.provider), row, now());
      res.json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.post('/api/intents/:id/refund', requireCaller('refunds'), (req, res, next) => {
    void (async () => {
      const row = getIntentRow(db, idParam(req) ?? -1);
      const b = body(req);
      const amountMinor = b.amount_minor === undefined ? undefined : Number(b.amount_minor);
      const idempotencyKey = typeof b.idempotency_key === 'string' && b.idempotency_key !== '' ? b.idempotency_key : null;
      await refundIntent(db, providerFor(row.provider), row, amountMinor, now(), idempotencyKey);
      res.json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.get('/api/ledger', requireCaller('ledger'), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json({ ...listLedger(db, { limit, offset }), limit, offset });
  });

  // Settle processing mock intents (a real PSP settles via webhook instead).
  app.post('/api/tick', requireCaller('tick'), (_req, res) => {
    res.json({ settled: settleProcessing(db, now()) });
  });

  // ── Terminal error middleware ──────────────────────────────────────
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof DomainError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
