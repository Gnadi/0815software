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
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { deleteDoc, indexDoc, search } from './search.js';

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
  const { db, auth } = opts;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-09', log: opts.logRequests === true }));
  app.use(express.json({ limit: '512kb' }));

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
    res.type('text/plain').send(renderMetrics('ps-09', gauges));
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

  // Index (upsert) a document.
  app.post('/api/index', requireCaller('index'), (req, res) => {
    const b = body(req);
    indexDoc(db, {
      collection: reqText(b, 'collection', 120),
      id: reqText(b, 'id', 200),
      title: typeof b.title === 'string' ? b.title : '',
      body: typeof b.body === 'string' ? b.body : '',
      facets: (b.facets ?? {}) as Record<string, string>,
      tenant: typeof b.tenant === 'string' ? b.tenant : null,
    });
    res.status(201).json({ indexed: true });
  });

  app.delete('/api/index/:collection/:id', requireCaller('index'), (req, res) => {
    const tenant = typeof req.query.tenant === 'string' ? req.query.tenant : null;
    const deleted = deleteDoc(db, req.params.collection as string, req.params.id as string, tenant);
    res.json({ deleted });
  });

  // Search a collection. Facet filters come in as `facet.<key>=<value>`.
  app.get('/api/search', requireCaller('search'), (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const collection = typeof req.query.collection === 'string' ? req.query.collection : '';
    if (!collection) fail(422, 'collection is required');
    const filters: { key: string; value: string }[] = [];
    for (const [k, v] of Object.entries(req.query)) {
      if (k.startsWith('facet.') && typeof v === 'string') filters.push({ key: k.slice('facet.'.length), value: v });
    }
    res.json(
      search(db, {
        collection,
        q,
        tenant: typeof req.query.tenant === 'string' ? req.query.tenant : null,
        filters,
        ...pageParams(req.query as Record<string, unknown>),
      }),
    );
  });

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
