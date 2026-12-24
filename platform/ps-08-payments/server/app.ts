import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  parseBearer,
  SERVICE_HEADER,
  sessionCookie,
  verifyIdentityToken,
  verifyToken,
  type AuthConfig,
  type SeamFetch,
  sessionCookieOf,
} from './auth.js';
import { callerMay, type ServiceCaller } from './callers.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  applyStripeNews,
  cancelIntent,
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
  syncIntent,
  syncOpen,
} from './payments.js';
import { mockProvider } from './providers/mock.js';
import { readStripeEvent, stripeProvider } from './providers/stripe.js';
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
  /** Where a customer goes after paying when the caller named no page (CHECKOUT_RETURN_URL). */
  checkoutReturnUrl?: string | null;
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
/** An address the provider sends the customer's browser to. */
function urlField(b: Record<string, unknown>, field: string): string | null {
  const raw = b[field];
  if (raw === undefined || raw === null || raw === '') return null;
  const url = typeof raw === 'string' && raw.length <= 2000 && URL.canParse(raw) ? new URL(raw) : null;
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    fail(422, 'Validation failed', [{ field, message: 'must be an http(s) address' }]);
  }
  return url.href;
}
function rawBodyOf(req: Request): string {
  return (req as Request & { rawBody?: string }).rawBody ?? '';
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, webhookSecret, now = Date.now } = opts;
  const fetchImpl = opts.fetchImpl ?? withRetry(defaultFetch);

  // Provider selection: Stripe when a key is configured, otherwise the
  // deterministic offline mock.
  const stripe: PaymentProvider | null = opts.stripeSecretKey ? stripeProvider(opts.stripeSecretKey, fetchImpl) : null;
  const defaultProvider = stripe ?? mockProvider;
  // An intent stays with the provider it was made for. Falling back to the
  // default would let the mock "settle" a Stripe intent once the key is gone.
  const providerFor = (name: string): PaymentProvider => {
    if (name === 'mock') return mockProvider;
    if (stripe && name === stripe.name) return stripe;
    return fail(409, `This intent belongs to "${name}", which is not configured (STRIPE_SECRET_KEY)`);
  };
  /** Ask about one intent on the way past, at most every few seconds; an answer that cannot be had is not an error here. */
  const SYNC_ON_READ_MS = 5_000;
  /** …and the reader waits this long for it at most: what is known already is an answer too. */
  const SYNC_WAIT_MS = 4_000;
  const refresh = async (row: { id: number; provider: string; checked_at: string | null }): Promise<void> => {
    if (!stripe || row.provider !== stripe.name) return;
    if (row.checked_at !== null && now() - Date.parse(row.checked_at) < SYNC_ON_READ_MS) return;
    const asking = syncIntent(db, stripe, getIntentRow(db, row.id), now()).catch((err: unknown) =>
      console.warn('[ps-08] could not ask the provider:', (err as Error).message),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([asking, new Promise((r) => (timer = setTimeout(r, SYNC_WAIT_MS)))]);
    clearTimeout(timer);
  };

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

  // A caller is the admin (session), a PS-01 principal through the identity
  // seam, or a machine whose own token was granted the route's scope. A
  // presented service token decides the request on its own: a known caller
  // asking outside its grant gets 403, an unknown token 401 — never a retry as
  // somebody else. The admitted machine is `res.locals.caller`.
  const requireCaller =
    (scope: string) =>
    (req: Request, res: Response, next: NextFunction): void => {
      const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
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
        void verifyIdentityToken(auth.identityUrl, auth.identityOrg, token, doFetch)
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
      help: 'Intents still processing that the provider has not been reached about for an hour (stuck if persistently high).',
      // One the provider was reached about within the hour is waiting for the
      // customer or their bank, not stuck.
      value: () =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM payment_intents pi
               WHERE (checked_at IS NULL OR checked_at < ?)
                 AND (SELECT type FROM intent_events e WHERE e.intent_id = pi.id ORDER BY e.id DESC LIMIT 1) = 'processing'`,
            )
            .get(new Date(now() - 3_600_000).toISOString()) as { n: number }
        ).n,
    },
    {
      name: 'payments_refunds_pending',
      help: 'Refunds asked for whose outcome the provider has not told yet.',
      value: () =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM refunds r
               WHERE (SELECT type FROM intent_events e WHERE e.intent_id = r.intent_id AND json_extract(e.meta, '$.refund') = r.id ORDER BY e.id DESC LIMIT 1) = 'refund_requested'`,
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
    const b = body(req);
    const eventType = typeof b.type === 'string' ? b.type : null;
    const news = provider === 'stripe' ? readStripeEvent(b) : null;
    const intentPublicId = provider === 'stripe' ? (news?.publicId ?? null) : typeof b.intent === 'string' ? b.intent : null;
    // In one transaction: a delivery that could not be taken in must not count
    // as received, or the provider's next try would be refused as a replay.
    const outcome = db.transaction((): { id: number; conflict?: string } | null => {
      if (!claimDelivery(db, provider, verdict, t)) return null;
      const id = storeWebhookEvent(db, { provider, eventType, intentPublicId, payload: raw, now: t });
      // A provider may only settle its OWN intents: the mock's key is not
      // Stripe's, and a delivery to one path must not move the other's money.
      const target = intentPublicId ? getByPublicId(db, intentPublicId) : undefined;
      if (target && target.provider !== provider) return { id, conflict: target.provider };
      if (news) applyStripeNews(db, news, t);
      if (provider === 'mock' && intentPublicId && eventType === 'payment.succeeded') reconcileSucceeded(db, intentPublicId, t);
      if (provider === 'mock' && intentPublicId && eventType === 'payment.failed') reconcileFailed(db, intentPublicId, t);
      return { id };
    })();
    if (outcome === null) {
      webhooksRejected++;
      fail(409, 'This webhook delivery was already received');
    }
    if (outcome.conflict !== undefined) {
      res.status(409).json({ error: `Intent belongs to provider "${outcome.conflict}", not "${provider}"`, id: outcome.id });
      return;
    }
    res.status(202).json({ id: outcome.id, signature_valid: true });
  });

  // ── Caller-gated ───────────────────────────────────────────────────
  /**
   * The intent a request wants to start, call off or refund. A machine may do
   * that to its own only: the shop's token must not send an invoice's money
   * back. An operator's session may touch any.
   */
  const ownIntent = (req: Request, res: Response) => {
    const row = getIntentRow(db, idParam(req) ?? -1);
    const caller = res.locals.caller as ServiceCaller | undefined;
    if (caller && row.caller !== null && row.caller !== caller.id) fail(403, 'This intent was created by another caller');
    return row;
  };

  const checkoutUrls = (b: Record<string, unknown>) => {
    const returnUrl = urlField(b, 'return_url') ?? opts.checkoutReturnUrl ?? null;
    return { returnUrl, cancelUrl: urlField(b, 'cancel_url') ?? returnUrl };
  };

  app.post('/api/intents', requireCaller('intents'), (req, res, next) => {
    void (async () => {
      const b = body(req);
      const reference = reqText(b, 'reference', 200);
      const currency = typeof b.currency === 'string' ? b.currency : 'EUR';
      const amountMinor = Number(b.amount_minor);
      const provider = b.provider === 'mock' ? 'mock' : defaultProvider.name;
      // Pretend money next to real money, in one ledger, for anyone who may ask for a payment.
      if (provider === 'mock' && stripe) fail(422, 'Validation failed', [{ field: 'provider', message: 'the mock is not available while Stripe is configured' }]);
      const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
      const description = b.description === undefined || b.description === null || b.description === '' ? null : reqText(b, 'description', 500);
      const confirm = b.confirm === true;
      // Starting a payment is a grant of its own, by whichever route it is asked for.
      const caller = res.locals.caller as ServiceCaller | undefined;
      if (confirm && caller && !callerMay(caller, 'intents:confirm')) fail(403, 'This service token is not granted "intents:confirm"');
      const urls = checkoutUrls(b);
      const { row, created } = createIntent(db, { reference, amountMinor, currency, provider, idempotencyKey, description, caller: caller?.id ?? null }, now());
      // A replay finishes what the first call did not get to.
      if (confirm && intentDetail(db, row).status === 'requires_payment') await confirmIntent(db, providerFor(row.provider), row, now(), urls);
      res.status(created ? 201 : 200).json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.get('/api/intents', requireCaller('intents'), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json({ ...listIntents(db, { limit, offset }), limit, offset });
  });

  app.get('/api/intents/:id', requireCaller('intents'), (req, res, next) => {
    void (async () => {
      const row = getIntentRow(db, idParam(req) ?? -1);
      await refresh(row);
      res.json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.post('/api/intents/:id/confirm', requireCaller('intents:confirm'), (req, res, next) => {
    void (async () => {
      const row = ownIntent(req, res);
      await confirmIntent(db, providerFor(row.provider), row, now(), checkoutUrls(body(req)));
      res.json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  // Whoever may start a payment may call it off, while nobody has paid.
  app.post('/api/intents/:id/cancel', requireCaller('intents:confirm'), (req, res, next) => {
    void (async () => {
      const row = ownIntent(req, res);
      await cancelIntent(db, providerFor(row.provider), row, now());
      res.json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.post('/api/intents/:id/refund', requireCaller('refunds'), (req, res, next) => {
    void (async () => {
      const row = ownIntent(req, res);
      const b = body(req);
      const amountMinor = b.amount_minor === undefined ? undefined : Number(b.amount_minor);
      const idempotencyKey = typeof b.idempotency_key === 'string' && b.idempotency_key !== '' ? b.idempotency_key : null;
      const done = await refundIntent(db, providerFor(row.provider), row, amountMinor, now(), idempotencyKey);
      // 202: asked for, outcome not known yet (amount_refund_pending_minor).
      res.status(done ? 200 : 202).json(intentDetail(db, getIntentRow(db, row.id)));
    })().catch(next);
  });

  app.get('/api/ledger', requireCaller('ledger'), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json({ ...listLedger(db, { limit, offset }), limit, offset });
  });

  // Settle processing mock intents, and ask Stripe about whatever is open.
  app.post('/api/tick', requireCaller('tick'), (_req, res, next) => {
    void (async () => {
      res.json({ settled: settleProcessing(db, now()), asked: stripe ? await syncOpen(db, stripe, now()) : 0 });
    })().catch(next);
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
    const refused = requestError(err);
    if (refused) {
      res.status(refused.status).json(refused.body);
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
