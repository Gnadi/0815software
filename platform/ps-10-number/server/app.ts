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
import { DomainError, fail, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { configure, getConfig, listConfigs, next, peek } from './numbering.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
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
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-10', log: opts.logRequests === true }));
  app.use(express.json({ limit: '64kb' }));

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

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [];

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
    res.type('text/plain').send(renderMetrics('ps-10', gauges));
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

  // Allocate the next number for a scope (atomic, gapless).
  app.post('/api/next', requireCaller('next'), (req, res) => {
    const scope = reqText(body(req), 'scope', 120);
    res.status(201).json(next(db, scope, now()));
  });

  // Configure a scope's format + period.
  app.post('/api/sequences', requireCaller('sequences'), (req, res) => {
    const b = body(req);
    const scope = reqText(b, 'scope', 120);
    const format = reqText(b, 'format', 200);
    res.status(201).json(configure(db, scope, format, b.period ?? 'none', now()));
  });

  app.get('/api/sequences', requireCaller('sequences'), (_req, res) => {
    res.json({ sequences: listConfigs(db) });
  });

  app.get('/api/sequences/:scope', requireCaller('sequences'), (req, res) => {
    const scope = req.params.scope as string;
    const config = getConfig(db, scope);
    res.json({ config: config ?? null, current: peek(db, scope, now()) });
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
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
