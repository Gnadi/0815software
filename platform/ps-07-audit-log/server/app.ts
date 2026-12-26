import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  nowIso,
  principalOf,
  requireAuth,
  SERVICE_HEADER,
  sessionCookie,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { findByIdempotencyKey, listEvents, pruneForRetention, recordEvent, verifyChain } from './audit.js';
import { exportSubject } from './export.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  now?: () => number;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** Days to keep events when POST /api/rotate runs; 0 keeps forever. */
  retentionDays?: number;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, now = Date.now, retentionDays = 0 } = opts;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-07', log: opts.logRequests === true }));
  app.use(express.json({ limit: '512kb' }));

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Verifying the chain walks every event, so cache the verdict for a minute.
  let chainCheck: { at: number; valid: boolean } | null = null;
  const gauges: Gauge[] = [
    {
      name: 'audit_chain_valid',
      help: 'Hash chain integrity (1 = verified, 0 = broken); rechecked at most once per minute.',
      value: () => {
        const t = now();
        if (!chainCheck || t - chainCheck.at >= 60_000) chainCheck = { at: t, valid: verifyChain(db).valid };
        return chainCheck.valid ? 1 : 0;
      },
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
    res.type('text/plain').send(renderMetrics('ps-07', gauges));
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

  // Record an event — a caller granted `events`.
  app.post('/api/events', (req, res) => {
    const admission = admitService(auth, req.headers[SERVICE_HEADER], 'events');
    if (!admission.ok) fail(admission.status, admission.error);
    const b = body(req);
    const actor = reqText(b, 'actor', 200);
    const action = reqText(b, 'action', 200);
    const resource = reqText(b, 'resource', 400);
    const idempotencyKey = typeof b.idempotency_key === 'string' && b.idempotency_key ? b.idempotency_key : null;
    // Replay of a known key returns the original event (200, not 201).
    const replay = idempotencyKey ? findByIdempotencyKey(db, idempotencyKey) : null;
    if (replay) {
      res.json(replay);
      return;
    }
    const event = recordEvent(
      db,
      {
        actor,
        action,
        resource,
        org: typeof b.org === 'string' ? b.org : null,
        before: b.before,
        after: b.after,
        // `actor` is the person the module says it acted for — its word.
        // Which module said so is ours: the token's principal, written over
        // anything the body put under the same key, and sealed into the chain
        // with the rest. A module can no longer file an event as another.
        metadata: { ...(isPlainObject(b.metadata) ? b.metadata : {}), caller: admission.caller.principal },
        idempotency_key: idempotencyKey,
      },
      now(),
    );
    res.status(201).json(event);
  });

  // ── Admin gate (reads + integrity) ─────────────────────────────────
  // One machine exception: the operator's subject export (`export`). A
  // presented token decides; a wrong one is not retried as an admin.
  const adminGate = requireAuth(auth, { fetch: opts.identityFetch });
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' && req.path === '/export' && req.headers[SERVICE_HEADER] !== undefined) {
      const admission = admitService(auth, req.headers[SERVICE_HEADER], 'export');
      if (!admission.ok) fail(admission.status, admission.error);
      next();
      return;
    }
    adminGate(req, res, next);
  });

  /**
   * Subject access / portability: everything this service holds about one
   * person. See server/export.ts for what that includes.
   */
  app.get('/api/export', (req, res) => {
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, subject, nowIso(now())));
  });

  app.get('/api/events', (req, res) => {
    const q = req.query;
    const page = pageParams(q as Record<string, unknown>);
    const result = listEvents(db, {
      actor: typeof q.actor === 'string' ? q.actor : undefined,
      resource: typeof q.resource === 'string' ? q.resource : undefined,
      action: typeof q.action === 'string' ? q.action : undefined,
      org: typeof q.org === 'string' ? q.org : undefined,
      since: typeof q.since === 'string' ? q.since : undefined,
      ...page,
    });
    res.json(result);
  });

  // Routine passes walk only what was appended since the last one that held.
  // `?full=1` re-walks the whole live log — the only pass that catches an edit
  // before that checkpoint — and is held to one a minute: it blocks the event
  // loop for as long as the log is long.
  let lastFullVerify = -Infinity;
  app.get('/api/verify', (req, res) => {
    const flag = (req.query as Record<string, unknown>).full;
    const full = flag === '1' || flag === 'true';
    if (full) {
      const t = now();
      if (t - lastFullVerify < 60_000) {
        res.setHeader('Retry-After', String(Math.ceil((lastFullVerify + 60_000 - t) / 1000)));
        res.status(429).json({ error: 'A full verification ran less than a minute ago' });
        return;
      }
      lastFullVerify = t;
    }
    res.json(verifyChain(db, { full }));
  });

  // Retention: prune events older than the configured window, advancing the
  // chain anchor so verification still holds. The body may only LENGTHEN the
  // window: RETENTION_DAYS is the operator's promise of how long the trail is
  // kept, and an override below it (`0.00001` used to be accepted) deleted the
  // whole log while /api/verify stayed green. RETENTION_DAYS=0 keeps every
  // event, so then nothing may be pruned at all.
  app.post('/api/rotate', (req, res) => {
    const raw = body(req).retention_days;
    let days = retentionDays;
    if (raw !== undefined && raw !== null) {
      const refuse = (message: string): never =>
        fail(422, 'Validation failed', [{ field: 'retention_days', message }]);
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) refuse('must be a whole number of days, at least 1');
      if (retentionDays === 0) refuse('retention is off (RETENTION_DAYS=0 keeps every event)');
      if ((raw as number) < retentionDays) refuse(`must be at least the configured ${retentionDays}`);
      days = raw as number;
    }
    // Filed under whoever asked: a shortened trail has to say who shortened it.
    res.json(pruneForRetention(db, days, now(), principalOf(res)));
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
