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
import { DomainError, fail, optionalDay, optionalInt, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  createBucket,
  deleteObject,
  downloadHeaders,
  getObject,
  listBuckets,
  listObjects,
  MAX_SIGN_TTL_SECONDS,
  putObject,
  retainedCount,
  signDownloadUrl,
  statObject,
  verifyDownload,
} from './storage.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  signingSecret: string;
  maxObjectBytes?: number;
  now?: () => number;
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

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, signingSecret, now = Date.now } = opts;
  const maxBytes = opts.maxObjectBytes ?? 10 * 1024 * 1024;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-06', log: opts.logRequests === true }));
  app.use(express.json({ limit: `${Math.ceil((maxBytes * 1.4) / (1024 * 1024)) + 1}mb` }));

  // A caller is either the admin (session) or a module (service token), with
  // A caller is the admin (session), a PS-01 principal through the identity
  // seam, or a machine whose own token was granted the route's scope. A
  // presented service token decides the request on its own: a known caller
  // asking outside its grant gets 403, an unknown token 401 — never a retry as
  // somebody else. The admitted machine is `res.locals.caller`.
  const requireCaller =
    (scopeOf: string | ((req: Request) => string)) =>
    (req: Request, res: Response, next: NextFunction): void => {
      const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
      if (token && verifyToken(auth, token)) {
        next();
        return;
      }
      if (req.headers[SERVICE_HEADER] !== undefined) {
        const scope = typeof scopeOf === 'string' ? scopeOf : scopeOf(req);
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
  /**
   * A machine is granted buckets, not the store: `objects:<bucket>` opens that
   * bucket and nothing else, so the module filing invoices cannot read the
   * support desk's attachments. Creating a bucket needs the grant for it too.
   */
  const inPathBucket = (req: Request): string => `objects:${String(req.params.bucket ?? '')}`;
  const inBodyBucket = (req: Request): string => {
    const name = (req.body as Record<string, unknown> | undefined)?.name;
    return `objects:${typeof name === 'string' ? name.trim() : ''}`;
  };

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [
    {
      name: 'files_objects_retained',
      help: 'Objects under retention: neither replaced nor deleted before their day.',
      value: () => retainedCount(db, now()),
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
    res.type('text/plain').send(renderMetrics('ps-06', gauges));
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

  // Signed download — PUBLIC, but the HMAC signature must be valid and fresh.
  app.get('/api/download', (req, res) => {
    if (!verifyDownload(signingSecret, req.query, now())) fail(403, 'Invalid or expired signature');
    const { info, content } = getObject(db, String(req.query.bucket), String(req.query.key));
    for (const [name, value] of Object.entries(downloadHeaders(info))) res.setHeader(name, value);
    res.send(content);
  });

  // ── Buckets ────────────────────────────────────────────────────────
  app.post('/api/buckets', requireCaller(inBodyBucket), (req, res) => {
    const name = reqText(body(req), 'name', 200);
    res.status(201).json(createBucket(db, name, now()));
  });
  app.get('/api/buckets', requireCaller('buckets'), (_req, res) => {
    res.json({ buckets: listBuckets(db) });
  });
  app.get('/api/objects/:bucket', requireCaller(inPathBucket), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json({ ...listObjects(db, req.params.bucket as string, { limit, offset }), limit, offset });
  });

  // ── Objects ────────────────────────────────────────────────────────
  app.put('/api/objects/:bucket/:key', requireCaller(inPathBucket), (req, res) => {
    const b = body(req);
    const base64 = typeof b.content_base64 === 'string' ? b.content_base64 : '';
    if (!base64) fail(422, 'content_base64 is required');
    const content = Buffer.from(base64, 'base64');
    if (content.length > maxBytes) fail(413, `Object exceeds the ${maxBytes}-byte limit`);
    const info = putObject(
      db,
      {
        bucket: req.params.bucket as string,
        key: req.params.key as string,
        content,
        contentType: typeof b.content_type === 'string' ? b.content_type : undefined,
        metadata: (b.metadata ?? {}) as Record<string, string>,
        retainUntil: optionalDay(b, 'retain_until', now()),
      },
      now(),
    );
    res.status(201).json(info);
  });

  app.get('/api/objects/:bucket/:key', requireCaller(inPathBucket), (req, res) => {
    const { info, content } = getObject(db, req.params.bucket as string, req.params.key as string);
    res.json({ ...info, content_base64: content.toString('base64') });
  });

  app.get('/api/objects/:bucket/:key/meta', requireCaller(inPathBucket), (req, res) => {
    res.json(statObject(db, req.params.bucket as string, req.params.key as string));
  });

  app.post('/api/objects/:bucket/:key/sign', requireCaller(inPathBucket), (req, res) => {
    statObject(db, req.params.bucket as string, req.params.key as string); // 404 if missing
    /**
     * The TTL is bounded, and that bound is the whole point of the route.
     *
     * A signed URL is the ONLY way this service hands an object to somebody
     * who holds no credential, and "time-limited" is the entire access-control
     * story behind it. `ttl_seconds` was read as any number at all: a caller
     * could ask for 1e11 seconds and get back a link valid for three thousand
     * years — a permanent, unrevocable, unauthenticated URL to a customer
     * document, indistinguishable in the response from a five-minute one. Past
     * roughly 1e15 the expiry is not even a representable date, and building
     * the ISO timestamp threw, so the same field also turned a typo into a 500.
     */
    const ttl = optionalInt(body(req), 'ttl_seconds', 1, MAX_SIGN_TTL_SECONDS) ?? 300;
    res.json(signDownloadUrl(signingSecret, req.params.bucket as string, req.params.key as string, ttl, now()));
  });

  app.delete('/api/objects/:bucket/:key', requireCaller(inPathBucket), (req, res) => {
    const deleted = deleteObject(db, req.params.bucket as string, req.params.key as string, now());
    if (!deleted) fail(404, 'Object not found');
    res.json({ deleted: true });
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
