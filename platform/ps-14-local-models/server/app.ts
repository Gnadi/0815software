import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  identityPrincipal,
  parseBearer,
  SERVICE_HEADER,
  sessionCookie,
  verifyToken,
  type AuthConfig,
  type SeamFetch,
  sessionCookieOf,
} from './auth.js';
import { DomainError, fail, pageParams } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { catalogEntry } from './catalog.js';
import { runChat, speeds } from './chat.js';
import type { Engine } from './engine.js';
import { Models } from './models.js';
import { Queue } from './queue.js';
import type { Status } from '../shared/types.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  engine: Engine;
  now?: () => number;
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  memoryMb?: number;
  /** LOCAL_MODELS_GPU, reported in /api/status. */
  gpu?: boolean;
  defaultModel?: string | null;
  keepAliveMinutes?: number;
  parallel?: number;
  maxWaiting?: number;
  maxWaitingPerCaller?: number;
  /** Handed back so index.ts can install and warm the default model. */
  onModels?: (models: Models) => void;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

/** The module a call is made for, as PS-04 names it: a caller id, nothing else. */
const ON_BEHALF_OF = /^[a-z0-9][a-z0-9:._-]{0,79}$/;

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, engine, now = Date.now } = opts;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-14', log: opts.logRequests === true }));
  // A conversation with a tool list fits easily; a megabyte is a mistake.
  app.use(express.json({ limit: '1mb' }));

  const memoryMb = opts.memoryMb ?? 16_384;
  const keepAliveMinutes = opts.keepAliveMinutes ?? 30;
  const models = new Models({ db, engine, memoryMb, defaultModel: opts.defaultModel ?? null, keepAliveMinutes, now });
  opts.onModels?.(models);
  const queue = new Queue({ parallel: opts.parallel ?? 1, maxWaiting: opts.maxWaiting ?? 32, maxWaitingPerCaller: opts.maxWaitingPerCaller ?? 8 });

  /**
   * Admin gate: a local admin session, or — with the identity seam — a PS-01
   * principal holding `platform:admin`, named on every change it makes.
   */
  const adminActor = async (req: Request): Promise<string | null> => {
    const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
    if (!token) return null;
    if (verifyToken(auth, token)) return auth.username;
    if (!auth.identityUrl) return null;
    const doFetch = opts.identityFetch ?? (globalThis.fetch as unknown as SeamFetch);
    return identityPrincipal(auth.identityUrl, auth.identityOrg, token, doFetch).catch(() => null);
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
  /** PS-04 with its token for `scope`. */
  const machine = (scope: string) => (req: Request, res: Response, next: NextFunction) => {
    const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
    if (!admission.ok) {
      res.status(admission.status).json({ error: admission.error });
      return;
    }
    res.locals.caller = admission.caller.id;
    next();
  };
  /** Reading the catalogue and the status: PS-04 (scope `chat`) or the admin. */
  const adminOrMachine = (scope: string) => (req: Request, res: Response, next: NextFunction) => {
    if (req.headers[SERVICE_HEADER] !== undefined) return machine(scope)(req, res, next);
    requireAdmin(req, res, next);
  };

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [
    { name: 'ps14_running', help: 'Answers being computed now', value: () => queue.snapshot().running },
    { name: 'ps14_waiting_interactive', help: 'Calls a person waits on, queued', value: () => queue.snapshot().waiting.interactive },
    { name: 'ps14_waiting_background', help: 'Background calls queued', value: () => queue.snapshot().waiting.background },
    { name: 'ps14_max_waiting', help: 'Calls that may wait at once', value: () => opts.maxWaiting ?? 32 },
  ];

  // Readiness: DB reachable and schema fully migrated (liveness is /api/health).
  // The engine is not part of it: a stack whose model is still downloading is
  // up, and says so in /api/status.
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
    res.type('text/plain').send(renderMetrics('ps-14', gauges));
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

  // ── Catalogue and state ────────────────────────────────────────────
  app.get('/api/models', adminOrMachine('chat'), async (_req, res) => {
    let list;
    try {
      list = await models.list();
    } catch (err) {
      fail(503, `The engine cannot be asked which models it holds: ${(err as Error).message}`);
    }
    res.json({ models: list.map((m) => ({ ...m, progress: models.downloadProgress(m.id) })) });
  });

  app.get('/api/status', adminOrMachine('chat'), async (_req, res) => {
    const status: Status = {
      engine: { reachable: false, version: null, problem: null },
      memory_mb: memoryMb,
      gpu: opts.gpu === true,
      default_model: opts.defaultModel ?? null,
      loaded: [],
      queue: queue.snapshot(),
      speed: speeds(db),
    };
    try {
      status.engine.version = await engine.version();
      status.engine.reachable = true;
      status.loaded = (await engine.loaded()).map((m) => ({ id: catalogEntry(m.name)?.id ?? null, engine_model: m.name }));
    } catch (err) {
      status.engine.problem = (err as Error).message;
    }
    res.json(status);
  });

  app.post('/api/models/:id/install', requireAdmin, (req, res) => {
    const { started } = models.install(String(req.params.id), res.locals.actor as string);
    res.status(started ? 202 : 200).json({ started });
  });

  app.delete('/api/models/:id', requireAdmin, async (req, res) => {
    await models.remove(String(req.params.id), res.locals.actor as string);
    res.json({ ok: true });
  });

  app.get('/api/model-events', requireAdmin, (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json(models.events(limit, offset));
  });

  // ── Answers (PS-04 only) ───────────────────────────────────────────
  /**
   * REQUEST_TIMEOUT_MS (hardening.ts, 30 s) closes an idle socket, and while
   * a call waits its turn or the model computes, the socket IS idle: every
   * answer longer than 30 s died at PS-04 as "socket hang up" with the model
   * still writing. Only after the caller proved it is PS-04 is the limit
   * lifted for this socket; ENGINE_TIMEOUT_SECONDS bounds the computing, the
   * queue's own limits the waiting, and a caller that goes away aborts both.
   */
  const waitsOnModel = (req: Request, _res: Response, next: NextFunction) => {
    req.socket.setTimeout?.(0);
    next();
  };

  app.post('/api/chat', machine('chat'), waitsOnModel, async (req, res) => {
    const raw = req.headers['x-on-behalf-of'];
    const onBehalfOf = typeof raw === 'string' && ON_BEHALF_OF.test(raw) ? raw : null;
    // The call is aborted when its caller goes, waiting or computing: nobody
    // would read the answer, and the next person should not wait for it.
    const gone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) gone.abort();
    });
    const priority = req.headers['x-priority'];
    const { answer, queueMs } = await runChat(
      { db, engine, models, queue, keepAliveMinutes, now },
      { caller: res.locals.caller as string, onBehalfOf, priorityHeader: typeof priority === 'string' ? priority : undefined, body: body(req), signal: gone.signal },
    );
    res.setHeader('X-Queue-Wait-Ms', String(queueMs));
    res.json(answer);
  });

  // How much each module used the model this month — counts and time, derived from the log.
  app.get('/api/usage', requireAdmin, (req, res) => {
    const month = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : new Date(now()).toISOString().slice(0, 7);
    const rows = db
      .prepare(
        `SELECT COALESCE(on_behalf_of, caller) AS caller, model, COUNT(*) AS calls,
                SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
                SUM(duration_ms) AS compute_ms, SUM(queue_ms) AS queue_ms,
                SUM(CASE WHEN outcome = 'ok' THEN 0 ELSE 1 END) AS failed
         FROM calls WHERE substr(at, 1, 7) = ? GROUP BY 1, 2 ORDER BY 1, 2`,
      )
      .all(month);
    res.json({ month, usage: rows });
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
