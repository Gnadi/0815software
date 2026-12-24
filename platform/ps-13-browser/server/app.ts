import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { admitService, checkCredentials, clearedCookie, createToken, SERVICE_HEADER, sessionCookie, type AuthConfig, type SeamFetch } from './auth.js';
import { DomainError, fail, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { exportSubject } from './export.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { Sessions } from './sessions.js';
import { parseRule, RuleError } from './sites.js';
import type { Engine } from './engine.js';
import type { PersonInput } from '../shared/types.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  now?: () => number;
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** The browser (server/chromium.ts in production, a scripted one in tests). */
  engine: Engine;
  /** BROWSER_MAX_SESSIONS / BROWSER_MAX_MINUTES. */
  maxSessions?: number;
  /** BROWSER_PREVIEW_ORIGINS (server/config.ts). */
  previewOrigins?: string[];
  maxMinutes?: number;
  /** BROWSER_RETENTION_DAYS. */
  retentionDays?: number;
  /** Handed back so index.ts can sweep expired sessions. */
  onSessions?: (sessions: Sessions) => void;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

const GIVE_PATH = /^\/api\/sessions\/\d+\/files\/give$/;

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, now = Date.now } = opts;
  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-13', log: opts.logRequests === true }));
  // Small bodies everywhere — but a file to upload, which is parsed only
  // after its caller proved who it is (below), not before.
  const smallJson = express.json({ limit: '64kb' });
  app.use((req, res, next) => (GIVE_PATH.test(req.path) ? next() : smallJson(req, res, next)));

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
    res.type('text/plain').send(renderMetrics('ps-13', gauges));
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

  const sessions = new Sessions({ db, engine: opts.engine, maxSessions: opts.maxSessions ?? 2, maxMinutes: opts.maxMinutes ?? 60, previewOrigins: opts.previewOrigins ?? [], retentionDays: opts.retentionDays, now });
  opts.onSessions?.(sessions);
  gauges.push({ name: 'ps13_open_sessions', help: 'Browser sessions open now', value: () => sessions.openCount });
  // The ceiling beside the count, so an alert can say "every browser busy"
  // without copying BROWSER_MAX_SESSIONS into the rule.
  gauges.push({ name: 'ps13_max_sessions', help: 'Browser sessions allowed at once', value: () => opts.maxSessions ?? 2 });

  /**
   * Only machines: the agent's side (scope `sessions`, the connector gateway)
   * and the person's side (scope `watch`, MOD-18's live view, which names the
   * person). The admin's session drives no browser and watches nobody's.
   */
  const machine = (scope: string) => (req: Request, res: Response, nextFn: NextFunction) => {
    const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
    if (!admission.ok) {
      res.status(admission.status).json({ error: admission.error });
      return;
    }
    res.locals.caller = admission.caller.id;
    nextFn();
  };
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, 'Session not found');
    return id;
  };
  const personOf = (req: Request) => {
    const raw = req.method === 'GET' ? (req.query as Record<string, unknown>).person : body(req).person;
    if (typeof raw !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(raw)) fail(422, 'Validation failed', [{ field: 'person', message: 'is the e-mail of the run’s person' }]);
    return raw as string;
  };

  /**
   * Subject access / portability: everything this service holds about one
   * person (server/export.ts). A caller granted `export` — the operator's own
   * token (deploy/export-subject.mjs).
   */
  app.get('/api/export', machine('export'), (req, res) => {
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, subject, new Date(now()).toISOString()));
  });

  // ── The agent's side ─────────────────────────────────────────────────
  app.post('/api/sessions', machine('sessions'), async (req, res) => {
    const b = body(req);
    const ref = reqText(b, 'ref', 200);
    const person = personOf(req);
    let rule;
    try {
      rule = parseRule(b.rule);
    } catch (err) {
      if (err instanceof RuleError) fail(422, 'Validation failed', [{ field: `rule.${err.field}`, message: err.message }]);
      throw err;
    }
    // Remembered sign-ins, as the caller keeps them (encrypted, per person,
    // agent and website); PS-13 loads only what this rule lets the person sign in to.
    if (b.storage_state !== undefined && (typeof b.storage_state !== 'string' || b.storage_state.length > 1_000_000)) {
      fail(422, 'Validation failed', [{ field: 'storage_state', message: 'is a storage state of at most 1 MB' }]);
    }
    const storageState = typeof b.storage_state === 'string' && b.storage_state !== '' ? b.storage_state : undefined;
    res.status(201).json({ session: await sessions.open({ caller: res.locals.caller, ref, person, rule, companyData: b.company_data === true, storageState }) });
  });

  app.get('/api/sessions/:id', machine('sessions'), async (req, res) => {
    res.json({ session: await sessions.viewForCaller(idOf(req), res.locals.caller) });
  });

  app.post('/api/sessions/:id/act', machine('sessions'), async (req, res) => {
    const b = body(req);
    const action = reqText(b, 'action', 40);
    const args = b.arguments && typeof b.arguments === 'object' && !Array.isArray(b.arguments) ? (b.arguments as Record<string, unknown>) : {};
    res.json({ result: await sessions.act(idOf(req), res.locals.caller, action, args) });
  });

  // Long-poll: answers as soon as the person did, or with "still waiting".
  app.get('/api/sessions/:id/waits/:wait', machine('sessions'), async (req, res) => {
    const timeout = Math.min(Math.max(Number((req.query as Record<string, unknown>).timeout_ms ?? 20_000) || 0, 0), 25_000);
    res.json({ result: await sessions.outcome(idOf(req), res.locals.caller, Number(req.params.wait), timeout) });
  });

  // The sign-ins its person asked to remember, handed over once: they live
  // only in memory here until the caller takes them.
  app.post('/api/sessions/:id/sign-ins/take', machine('sessions'), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sign_ins: sessions.takeRemembered(idOf(req), res.locals.caller) });
  });

  // The files that came down after a yes, handed over once — for the run's report.
  app.post('/api/sessions/:id/files/take', machine('sessions'), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ files: sessions.takeFiles(idOf(req), res.locals.caller).map((f) => ({ name: f.name, type: f.type, size: f.size, sha256: f.sha256, content: f.content.toString('base64') })) });
  });

  // A file the agent may upload, handed over by its caller; the person says
  // yes before it goes anywhere. 10 MB at most, base64 in JSON.
  app.post('/api/sessions/:id/files/give', machine('sessions'), express.json({ limit: '14mb' }), (req, res) => {
    const b = body(req);
    const name = reqText(b, 'name', 200);
    const content = typeof b.content === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(b.content) ? Buffer.from(b.content, 'base64') : null;
    if (!content) throw new DomainError(422, 'Validation failed', [{ field: 'content', message: 'is the file, base64' }]);
    res.status(201).json({ file: sessions.giveFile(idOf(req), res.locals.caller, { name, content }) });
  });

  app.delete('/api/sessions/:id', machine('sessions'), async (req, res) => {
    await sessions.closeForCaller(idOf(req), res.locals.caller);
    res.json({ ok: true });
  });

  // ── The admin's side (scope `login-sites`, MOD-18 for `manage`) ──────
  app.get('/api/login-sites', machine('login-sites'), (_req, res) => {
    res.json(sessions.loginSites());
  });
  app.post('/api/login-sites/block', machine('login-sites'), (req, res) => {
    const b = body(req);
    sessions.blockLoginSite(reqText(b, 'host', 253), reqText(b, 'actor', 320));
    res.json(sessions.loginSites());
  });
  app.post('/api/login-sites/unblock', machine('login-sites'), (req, res) => {
    if (!sessions.unblockLoginSite(reqText(body(req), 'host', 253))) fail(404, 'Not blocked');
    res.json(sessions.loginSites());
  });

  // ── The person's side ────────────────────────────────────────────────
  app.get('/api/people/sessions', machine('watch'), (req, res) => {
    res.json({ sessions: sessions.list(personOf(req)) });
  });

  app.get('/api/sessions/:id/view', machine('watch'), async (req, res) => {
    res.json({ session: await sessions.view(idOf(req), personOf(req)) });
  });

  // JSON, not an image: the picture travels through the caller's own API
  // client, and nothing may cache it.
  app.get('/api/sessions/:id/frame', machine('watch'), async (req, res) => {
    const frame = await sessions.frame(idOf(req), personOf(req));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ frame: frame ? frame.toString('base64') : null, type: 'image/jpeg' });
  });

  app.post('/api/sessions/:id/takeover', machine('watch'), async (req, res) => {
    res.json({ session: await sessions.takeOver(idOf(req), personOf(req), body(req).confirm_site === true) });
  });

  app.post('/api/sessions/:id/input', machine('watch'), async (req, res) => {
    const e = body(req).event as Record<string, unknown> | undefined;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    let event: PersonInput | null = null;
    if (e?.type === 'click' && !Number.isNaN(num(e.x)) && !Number.isNaN(num(e.y))) event = { type: 'click', x: num(e.x), y: num(e.y) };
    else if (e?.type === 'scroll' && !Number.isNaN(num(e.dy))) event = { type: 'scroll', x: num(e.x) || 0, y: num(e.y) || 0, dy: num(e.dy) };
    else if (e?.type === 'key' && typeof e.key === 'string' && e.key.length <= 20) event = { type: 'key', key: e.key };
    else if (e?.type === 'text' && typeof e.text === 'string' && e.text.length <= 500) event = { type: 'text', text: e.text };
    if (!event) fail(422, 'Validation failed', [{ field: 'event', message: 'is a click, scroll, key or text' }]);
    await sessions.input(idOf(req), personOf(req), event!);
    res.status(204).end();
  });

  app.post('/api/sessions/:id/give-back', machine('watch'), async (req, res) => {
    res.json({ session: await sessions.giveBack(idOf(req), personOf(req), body(req).remember === true) });
  });

  app.post('/api/sessions/:id/confirm', machine('watch'), async (req, res) => {
    const approve = body(req).approve;
    if (typeof approve !== 'boolean') fail(422, 'Validation failed', [{ field: 'approve', message: 'must be true or false' }]);
    res.json({ session: await sessions.confirm(idOf(req), personOf(req), approve as boolean) });
  });

  app.post('/api/sessions/:id/pause', machine('watch'), async (req, res) => {
    res.json({ session: await sessions.pause(idOf(req), personOf(req)) });
  });

  app.post('/api/sessions/:id/resume', machine('watch'), async (req, res) => {
    res.json({ session: await sessions.resume(idOf(req), personOf(req)) });
  });

  app.post('/api/sessions/:id/stop', machine('watch'), async (req, res) => {
    await sessions.closeForPerson(idOf(req), personOf(req));
    res.json({ ok: true });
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
