import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { requestError } from './request-errors.js';
import type Database from 'better-sqlite3';
import { getResource, resources, type ResourceDef } from '../shared/resources.js';
import {
  accessOf,
  actorOf,
  checkCredentials,
  clearedCookie,
  requireAuth,
  sessionCookie,
  type AuthConfig,
  endSession,
  openSessions,
  revokeCookie,
  sessionRoutes,
  type SessionCheck,
  usesDefaultCredentials,
} from './auth.js';
import { peerMay, type PeerScope, type PeerTokens } from './peer-callers.js';
import { mountSubjectExport } from './subject-export.js';
import { subjectRules } from './subject-rows.js';
import { mountChangeLog } from './change-log.js';
import { createHandoff, isRedeemPath, requestedAccess, signOutResponse } from './handoff.js';
import { parseSummaryContext } from '../shared/summary.js';
import { moduleSummary } from './summary.js';
import { toCsv } from './csv.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import { validateRecord } from './validate.js';
import { pageOr422 } from './paging.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

interface ListQuery {
  where: string;
  params: (string | number)[];
  orderBy: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Build WHERE/ORDER BY from query params. Column names are whitelisted. */
function buildListQuery(resource: ResourceDef, query: Request['query']): ListQuery {
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  const search = str(query.search);
  if (search) {
    const searchable = resource.fields.filter((f) => f.type === 'text' || f.type === 'select');
    if (searchable.length > 0) {
      clauses.push(`(${searchable.map((f) => `"${f.name}" LIKE ? ESCAPE \'\\\'`).join(' OR ')})`);
      for (const _ of searchable) params.push(likeTerm(search));
    }
  }

  for (const field of resource.fields) {
    const value = str(query[`f_${field.name}`]);
    if (value === undefined) continue;
    switch (field.type) {
      case 'text':
        clauses.push(`"${field.name}" LIKE ? ESCAPE \'\\\'`);
        params.push(likeTerm(value));
        break;
      case 'number':
      case 'money':
        clauses.push(`"${field.name}" = ?`);
        params.push(Number(value));
        break;
      case 'boolean':
        clauses.push(`"${field.name}" = ?`);
        params.push(value === 'true' || value === '1' ? 1 : 0);
        break;
      default:
        clauses.push(`"${field.name}" = ?`);
        params.push(value);
    }
  }

  const sortable = new Set(['id', ...resource.fields.map((f) => f.name)]);
  const sort = str(query.sort);
  const column = sort && sortable.has(sort) ? sort : 'id';
  const dir = str(query.dir) === 'desc' ? 'DESC' : 'ASC';

  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
    // The id tiebreaker keeps pages stable: sorted by a column with ties
    // (status, a shared city), SQLite may order the tied rows differently on
    // each query, and a row could then appear on two pages or on none.
    orderBy: column === 'id' ? `ORDER BY id ${dir}` : `ORDER BY "${column}" ${dir}, id ${dir}`,
  };
}

/**
 * The most ids one request may address. Every id becomes a bound parameter in
 * an `IN (...)`, and SQLite refuses a statement carrying more than 32766 of
 * them by THROWING — which reached the client as a 500 on a request whose only
 * fault was being too large. The cap is well under that and well over the
 * 200-row maximum page, so no selection the UI can make ever hits it.
 */
const MAX_IDS = 1000;

/**
 * An `ids` batch: the query parameter of the CSV export, or the body of
 * bulk-delete.
 *
 * Three outcomes, not two. `absent` and `invalid` used to collapse into the
 * same `null`, and the export read that as "no filter" — so `?ids=1,abc`
 * quietly exported the WHOLE table instead of refusing a malformed filter. A
 * request that asks for something impossible is told so; a request that asks
 * for nothing gets the unfiltered list it asked for.
 */
type IdBatch =
  | { kind: 'absent' }
  | { kind: 'ids'; ids: number[] }
  | { kind: 'invalid'; message: string };

function parseIds(raw: unknown): IdBatch {
  if (raw === undefined || raw === null || raw === '') return { kind: 'absent' };
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (values === null) return { kind: 'invalid', message: 'ids must be a list of positive integers' };
  if (values.length === 0) return { kind: 'absent' };
  if (values.length > MAX_IDS) {
    return { kind: 'invalid', message: `ids must hold at most ${MAX_IDS} entries (got ${values.length})` };
  }
  const ids = values.map(Number);
  if (!ids.every((n) => Number.isInteger(n) && n > 0)) {
    return { kind: 'invalid', message: 'ids must be a list of positive integers' };
  }
  return { kind: 'ids', ids };
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  auth: AuthConfig;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional PS-07 Audit integration; defaults to a no-op (standalone). */
  platform?: PlatformHooks;
  verifyLogin?: LoginVerifier;
  /**
   * Asks PS-01 whether a signed-in session may go on (sso.ts:
   * buildSessionCheck). Null — standalone — keeps sessions until they expire
   * or are signed out.
   */
  checkSession?: SessionCheck | null;
  /**
   * The modules that may ask this one for something (PEER_CALLERS, server/peer-callers.ts). When set, it is the
   * only credential that opens the shell summary and the handoff routes — the
   * caller is another service in the same stack, not a human. Unset means all
   * of them are closed, which is the standalone default.
   */
  serviceToken?: PeerTokens;
  /**
   * The shell origins allowed to embed this module and to sign users into it
   * (SHELL_ORIGIN). Empty — the default — leaves the handoff routes unmounted
   * entirely and keeps `X-Frame-Options: DENY` in `hardening.ts`. A list, so a
   * stack can run both MOD-15 Workspace and MOD-16 Mosaic.
   */
  shellOrigins?: string[];
  /**
   * Which credentials the login form should name, served as-is from
   * GET /api/auth-mode. Defaults to this module's own — the standalone case.
   */
  loginMode?: LoginMode;
}

export function createApp({ db, hardening, auth, staticDir, platform = noopPlatform, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [] }: AppOptions): express.Express {
  const app = express();
  // Sessions are rows in this module's database, so they can be ended (auth.ts).
  const sessions = openSessions(db, auth, checkSession);
  const handoff = shellOrigins.length > 0 ? createHandoff(sessions) : null;

  // Transport hardening: security headers, a default-deny CORS policy and
  // per-IP rate limits. Mounted only when a config is passed — index.ts always
  // passes one, tests do not, so suites stay unthrottled and deterministic.
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  app.use(express.json({ limit: '1mb' }));

  const findResource = (req: Request, res: Response): ResourceDef | undefined => {
    const resource = getResource(req.params.resource as string);
    if (!resource) res.status(404).json({ error: 'Unknown resource' });
    return resource;
  };

  // ── Public routes ────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Readiness for a deployment healthcheck: the database is reachable and the
  // schema is in place. Liveness (the process answers at all) is /api/health.
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  // Which credentials this deployment accepts, read by the login form before
  // anyone is signed in — hence public. With SSO configured, PS-01 validates
  // logins and this module's own admin credentials are rejected, so a form
  // advertising them would send people at a password that cannot work. The org
  // slug is deployment configuration, not a secret.
  app.get('/api/auth-mode', (_req, res) => {
    res.json({ ...loginMode, defaultCredentials: usesDefaultCredentials(auth) });
  });

  app.post('/api/login', async (req, res) => {
    const { username, password, otp } = (req.body ?? {}) as Record<string, unknown>;
    // SSO seam: when IDENTITY_URL is set, PS-01 validates the credentials;
    // otherwise the local admin credentials do. Either way the module mints
    // its own session below, so the rest of the request path is unchanged.
    const viaSso = await verifyLogin(username, password, otp, deviceOf(req));
    // An unreachable PS-01 is not a wrong password. Saying 401 here would tell
    // the user to check credentials that were never checked, and would let a
    // broken identity deployment look like a wave of bad logins; 503 says what
    // actually happened, to the user and to whatever is monitoring this.
    if (viaSso !== null && !viaSso.ok && viaSso.reason === 'unavailable') {
      res.status(503).json({ error: 'Identity service unavailable' });
      return;
    }
    // The account has a second factor: the form shows the code field on
    // `is required` and says the code was wrong on `is invalid`. Same answer
    // shape as PS-01's, so a form reads one contract whichever it talks to.
    if (viaSso !== null && !viaSso.ok && typeof viaSso.reason === 'string' && viaSso.reason.startsWith('otp_')) {
      res.status(401).json(secondFactorAnswer(viaSso));
      return;
    }
    // Who signed in: the PS-01 identity when SSO validated it, the local admin
    // otherwise. It rides in the session token and ends up on every audit
    // entry and history row the session writes.
    const actor =
      viaSso === null
        ? checkCredentials(auth, username, password)
          ? auth.username
          : null
        : viaSso.ok
          ? viaSso.actor
          : null;
    if (actor === null) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    // The level rides in the session next to the actor: the local admin manages,
    // a PS-01 identity gets what its module permissions grant.
    const access = viaSso !== null && viaSso.ok ? viaSso.access : 'manage';
    res.setHeader('Set-Cookie', sessionCookie(auth, sessions.create(actor, access, viaSso?.ok ? { kind: 'token', token: viaSso.identityToken } : null)));
    res.json({ ok: true, username: actor, access, ...(viaSso?.ok && viaSso.recoveryCodes ? { recovery_codes: viaSso.recoveryCodes } : {}) });
  });

  // ── Machine-to-machine ───────────────────────────────────────────────
  // Authenticated with the platform machine token, NOT a staff session: the
  // caller is another service in the same stack. With no token configured
  // every route below is closed, which is the standalone default.
  //
  // This module answers with `res.status(...)` rather than throwing: it has no
  // DomainError and no error-mapping middleware, and adding one here just for
  // these routes would leave two error idioms in one file.
  function refuseWithoutServiceToken(req: Request, res: Response, scope: PeerScope): boolean {
    if (!peerMay(serviceToken, req.headers['x-service-token'], scope)) {
      res.status(401).json({ error: 'Service token required' });
      return true;
    }
    return false;
  }

  /** The parsed JSON body, or an empty object. */
  function payload(req: Request): Record<string, unknown> {
    return typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
  }

  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

  // What this module looks like on a shell's board (shared/summary.ts).
  app.get('/api/summary', (req, res, next) => {
  // Only ours when a machine token is actually presented.
    //
    // MOD-11 already serves a session-guarded /api/summary of its own, and this
    // route is mounted above the session gate, so without the fallthrough it
    // would shadow that endpoint and answer 401 to the module's own frontend.
    // Rather than give one module a different path from the other fourteen —
    // the contract is worth more than the collision is expensive — this route
    // claims only the requests that are unambiguously the shell's.
    if (req.headers['x-service-token'] === undefined) {
      next();
      return;
    }
        if (refuseWithoutServiceToken(req, res, 'read')) return;
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>)));
  });

  // ── Shell handoff ────────────────────────────────────────────────────
  // Mounted only when the operator named a shell in SHELL_ORIGIN, so a
  // standalone module has no such surface at all. See handoff.ts for why the
  // destination is signed into the ticket rather than passed alongside it.
  if (handoff) {
    app.post('/api/session/handoff', (req, res) => {
      if (refuseWithoutServiceToken(req, res, 'session')) return;
      const { actor, path, access } = payload(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') {
        res.status(422).json({ error: 'actor is required' });
        return;
      }
      const target = path === undefined ? '/' : path;
      if (!isRedeemPath(target)) {
        res.status(422).json({ error: 'path must be module-relative' });
        return;
      }
      if (level === null) {
        res.status(422).json({ error: 'access must be view, edit or manage' });
        return;
      }
      res.json(handoff.issue(actor.trim(), target, Date.now(), level));
    });

    app.post('/api/session/issue', (req, res) => {
      if (refuseWithoutServiceToken(req, res, 'session')) return;
      const { actor, access } = payload(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') {
        res.status(422).json({ error: 'actor is required' });
        return;
      }
      if (level === null) {
        res.status(422).json({ error: 'access must be view, edit or manage' });
        return;
      }
      res.json(handoff.issueSession(actor.trim(), Date.now(), level));
    });

    // The browser lands here from an iframe `src`. Deliberately NOT under
    // /api: it is a navigation, and it must stay outside the session gate
    // below — it is how a session is obtained in the first place.
    app.get('/session/handoff', (req, res) => {
      const result = handoff.redeem(req.query.ticket);
      if (!result.ok) {
        // One status for all three verdicts. Which of "never issued",
        // "already used" and "expired" a ticket hit is not something an
        // unauthenticated caller gets to probe for.
        res.status(401).type('text/plain').send('Handoff ticket is not valid');
        return;
      }
      res.setHeader('Set-Cookie', result.cookie);
      res.redirect(302, result.location);
    });

    // The shell signs the person out here too (handoff.ts: signOutResponse).
    app.get('/session/logout', (req, res) => {
      const out = signOutResponse(req.headers['sec-fetch-site'], clearedCookie(), () => revokeCookie(sessions, req.headers.cookie, 'shell sign-out'));
      res.status(out.status).set(out.headers).send(out.body);
    });
  }

  // ── Everything below requires a valid session ────────────────────────
  // Writes from pages of another origin are refused there (auth.ts:
  // crossSiteWrite); the shells and the operator's CORS allow-list are the
  // exceptions.
  app.use('/api', requireAuth(sessions, { allowedOrigins: [...shellOrigins, ...(hardening?.corsOrigins ?? [])] }));
  // Sign out everywhere; who is signed in, and ending their sessions (manage).
  app.use('/api', sessionRoutes(sessions));
  // Who changed what, for every write below (server/change-log.ts).
  mountChangeLog(app, { db, actorOf: (res) => actorOf(res, auth) });

  app.post('/api/logout', (_req, res) => {
    endSession(sessions, res);
    res.json({ ok: true });
  });

  app.get('/api/config', (_req, res) => {
    res.json({ resources, username: actorOf(res, auth), access: accessOf(res) });
  });

  app.get('/api/:resource/export.csv', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;

    const batch = parseIds(req.query.ids);
    if (batch.kind === 'invalid') {
      res.status(422).json({ error: batch.message });
      return;
    }
    let rows: Record<string, unknown>[];
    if (batch.kind === 'ids') {
      const { ids } = batch;
      rows = db
        .prepare(`SELECT * FROM "${resource.name}" WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
        .all(...ids) as Record<string, unknown>[];
    } else {
      const q = buildListQuery(resource, req.query);
      rows = db
        .prepare(`SELECT * FROM "${resource.name}" ${q.where} ${q.orderBy}`)
        .all(...q.params) as Record<string, unknown>[];
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${resource.name}.csv"`);
    res.send(toCsv(resource, rows));
  });

  app.get('/api/:resource', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;

    const page = pageOr422(req, res);
    if (!page) return;
    const q = buildListQuery(resource, req.query);
    const { total } = db
      .prepare(`SELECT COUNT(*) AS total FROM "${resource.name}" ${q.where}`)
      .get(...q.params) as { total: number };
    const rows = db
      .prepare(`SELECT * FROM "${resource.name}" ${q.where} ${q.orderBy} LIMIT ? OFFSET ?`)
      .all(...q.params, page.limit, page.offset);
    res.json({ rows, total, limit: page.limit, offset: page.offset });
  });

  app.get('/api/:resource/:id', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;
    const row = db.prepare(`SELECT * FROM "${resource.name}" WHERE id = ?`).get(req.params.id);
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.json(row);
  });

  app.post('/api/:resource', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;

    const { errors, values } = validateRecord(resource, req.body);
    if (errors.length > 0) {
      res.status(422).json({ error: 'Validation failed', details: errors });
      return;
    }
    const columns = resource.fields.map((f) => f.name);
    const info = db
      .prepare(
        `INSERT INTO "${resource.name}" (${columns.map((c) => `"${c}"`).join(',')})
         VALUES (${columns.map(() => '?').join(',')})`,
      )
      .run(...columns.map((c) => values[c]));
    const row = db.prepare(`SELECT * FROM "${resource.name}" WHERE id = ?`).get(info.lastInsertRowid);
    void platform.audit({ actor: actorOf(res, auth), action: `${resource.name}.created`, resource: `${resource.name}:${info.lastInsertRowid}`, after: row });
    res.status(201).json(row);
  });

  app.put('/api/:resource/:id', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;

    const existing = db.prepare(`SELECT id FROM "${resource.name}" WHERE id = ?`).get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const { errors, values } = validateRecord(resource, req.body);
    if (errors.length > 0) {
      res.status(422).json({ error: 'Validation failed', details: errors });
      return;
    }
    const columns = resource.fields.map((f) => f.name);
    db.prepare(
      `UPDATE "${resource.name}" SET ${columns.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`,
    ).run(...columns.map((c) => values[c]), req.params.id);
    const row = db.prepare(`SELECT * FROM "${resource.name}" WHERE id = ?`).get(req.params.id);
    void platform.audit({ actor: actorOf(res, auth), action: `${resource.name}.updated`, resource: `${resource.name}:${req.params.id}`, after: row });
    res.json(row);
  });

  app.delete('/api/:resource/:id', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;
    const info = db.prepare(`DELETE FROM "${resource.name}" WHERE id = ?`).run(req.params.id);
    if (info.changes === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    void platform.audit({ actor: actorOf(res, auth), action: `${resource.name}.deleted`, resource: `${resource.name}:${req.params.id}` });
    res.json({ ok: true });
  });

  app.post('/api/:resource/bulk-delete', (req, res) => {
    const resource = findResource(req, res);
    if (!resource) return;
    const batch = parseIds((req.body as Record<string, unknown> | undefined)?.ids);
    if (batch.kind !== 'ids') {
      res.status(422).json({
        error: batch.kind === 'invalid' ? batch.message : 'Body must be {"ids": [1, 2, ...]}',
      });
      return;
    }
    const { ids } = batch;
    const marks = ids.map(() => '?').join(',');
    // Which of the ids existed, read in the same transaction as the delete: one
    // audit event per row actually removed, as a single delete records it —
    // not one per id asked for, and not one for the whole batch.
    const deleted = db.transaction(() => {
      const found = db.prepare(`SELECT id FROM "${resource.name}" WHERE id IN (${marks})`).all(...ids) as { id: number }[];
      db.prepare(`DELETE FROM "${resource.name}" WHERE id IN (${marks})`).run(...ids);
      return found.map((r) => r.id);
    })();
    const actor = actorOf(res, auth);
    for (const id of deleted) void platform.audit({ actor, action: `${resource.name}.deleted`, resource: `${resource.name}:${id}` });
    res.json({ ok: true, deleted: deleted.length });
  });

  // ── Static client (production build) ─────────────────────────────────
  if (staticDir) {
    app.use(
      express.static(staticDir, {
        // The service worker and the page that loads it are checked on every
        // visit, so a new deployment reaches an installed app on its next start.
        setHeaders(res, file) {
          if (file.endsWith('sw.js') || file.endsWith('index.html') || file.endsWith('.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api')) {
        res.sendFile('index.html', { root: staticDir });
        return;
      }
      next();
    });
  }

  // ── Terminal error middleware ────────────────────────────────────────
  // JSON for the API's callers; express' own handler would send a page, with
  // the stack trace in it outside production.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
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
