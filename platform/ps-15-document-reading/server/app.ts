import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  COOKIE_NAME,
  createToken,
  identityPrincipal,
  parseBearer,
  parseCookies,
  SERVICE_HEADER,
  sessionCookie,
  verifyToken,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import { DomainError, fail, pageParams } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import type { AiPlatform } from './ai.js';
import { readInvoice } from './reading.js';
import { isTier, type ExtractInvoiceRequest } from '../shared/types.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  /** PS-04, when AI_URL is set; null, no model is ever asked. */
  ai?: AiPlatform | null;
  /** How long a reading may wait on PS-04 (AI_TIMEOUT_SECONDS). */
  aiTimeoutMs?: number;
  now?: () => number;
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, now = Date.now } = opts;
  const ai = opts.ai ?? null;
  const aiTimeoutMs = opts.aiTimeoutMs ?? 120_000;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-15', log: opts.logRequests === true }));
  // A scanned invoice is megabytes, base64 a third more; only this route
  // takes that much, so the parser for it runs before the general one.
  app.use('/api/read', express.json({ limit: '14mb' }));
  app.use(express.json({ limit: '64kb' }));

  /**
   * Admin gate: a local admin session, or — with the identity seam — a PS-01
   * principal holding `platform:admin`.
   */
  const adminActor = async (req: Request): Promise<string | null> => {
    const token = parseBearer(req.headers.authorization) ?? parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (!token) return null;
    if (verifyToken(auth, token)) return auth.username;
    if (!auth.identityUrl) return null;
    const doFetch = opts.identityFetch ?? (globalThis.fetch as unknown as SeamFetch);
    return identityPrincipal(auth.identityUrl, token, doFetch).catch(() => null);
  };
  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    void adminActor(req).then((actor) => {
      if (actor === null) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      res.locals.actor = actor;
      next();
    });
  };
  /**
   * A module with its token for `scope`, or the admin. A presented service
   * token decides on its own: outside its grant 403, unknown 401 — never a
   * second try as somebody else.
   */
  const callerOr = (scope: string) => (req: Request, res: Response, next: NextFunction) => {
    if (req.headers[SERVICE_HEADER] === undefined) return requireAdmin(req, res, next);
    const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
    if (!admission.ok) {
      res.status(admission.status).json({ error: admission.error });
      return;
    }
    res.locals.caller = admission.caller.id;
    next();
  };
  /**
   * REQUEST_TIMEOUT_MS (hardening.ts, 30 s) closes an idle socket, and while
   * PS-04 asks a model the socket IS idle: a local model loading from disk
   * would die here as "socket hang up" with the answer still coming. Only
   * this route waits that long, and only as long as AI_TIMEOUT_SECONDS.
   */
  const waitsOnModel = (req: Request, _res: Response, next: NextFunction) => {
    const limit = opts.hardening?.requestTimeoutMs ?? 0;
    if (limit > 0) req.socket.setTimeout?.(Math.max(limit, aiTimeoutMs + 30_000));
    next();
  };

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Nothing here waits or queues: the request counters are the whole story.
  const gauges: Gauge[] = [];

  // Readiness: DB reachable and schema fully migrated (liveness is /api/health).
  // PS-04 is not part of it: without it e-invoices and labelled text are still read.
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
    res.type('text/plain').send(renderMetrics('ps-15', gauges));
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

  // What a module can offer: with PS-04, reading by a model; without, not.
  app.get('/api/status', callerOr('read'), (_req, res) => {
    res.json({ ai: { configured: ai !== null } });
  });

  // ── Reading ────────────────────────────────────────────────────────
  app.post('/api/read/invoice', waitsOnModel, callerOr('read'), async (req, res) => {
    const b = body(req);
    const own = (b.own ?? {}) as Record<string, unknown>;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 10) : undefined);
    const input: ExtractInvoiceRequest = {
      content_base64: typeof b.content_base64 === 'string' ? b.content_base64 : undefined,
      content_type: typeof b.content_type === 'string' ? b.content_type : undefined,
      filename: typeof b.filename === 'string' ? b.filename : undefined,
      text: typeof b.text === 'string' ? b.text : undefined,
      own: { names: strings(own.names), vat_ids: strings(own.vat_ids), ibans: strings(own.ibans) },
    };
    if (b.provider !== undefined && b.provider !== null && b.provider !== '') {
      if (typeof b.provider !== 'string' || !/^[a-z][a-z-]{1,30}$/.test(b.provider)) fail(422, 'Validation failed', [{ field: 'provider', message: 'is not a provider name' }]);
      input.provider = b.provider;
    }
    if (b.tier !== undefined && b.tier !== null) {
      if (!isTier(b.tier)) fail(422, 'Validation failed', [{ field: 'tier', message: 'must be small, medium or large' }]);
      input.tier = b.tier;
    }
    res.json(await readInvoice(db, ai, input, now()));
  });

  // That documents were read and how — never what they said.
  app.get('/api/readings', requireAdmin, (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const readings = db
      .prepare('SELECT id, document_sha256, source, syntax, embedded, provider, model, fields_found, warning_count, created_at FROM readings ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(limit, offset);
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM readings').get() as { n: number };
    res.json({ readings, total: n, limit, offset });
  });

  app.use((err: unknown, _req: Request, res: Response, nextFn: NextFunction) => {
    if (res.headersSent) {
      nextFn(err);
      return;
    }
    if (err instanceof DomainError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    // The JSON parser's own refusals (too large, malformed) are the caller's
    // mistake and say so, rather than surfacing as a 500.
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'The request is too large' : 'The request body is not valid JSON' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
