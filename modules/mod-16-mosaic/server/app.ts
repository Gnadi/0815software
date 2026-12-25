import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import {
  accessOf,
  actorOf,
  checkCredentials,
  requireAuth,
  sessionCookie,
  type AuthConfig,
  endSession,
  openSessions,
  sessionRoutes,
  type SessionCheck,
  usesDefaultCredentials,
} from './auth.js';
import {
  addPane,
  createBoard,
  deleteBoard,
  deletePane,
  DomainError,
  ensureBoards,
  getBoard,
  placePanes,
  readPreferences,
  renameBoard,
  writeActiveBoard,
} from './boards.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import type { PeerTokens } from './peer-callers.js';
import { mountSubjectExport } from './subject-export.js';
import { subjectRules } from './subject-rows.js';
import type { PeerClient } from './peers.js';
import { createGrants, type Grants } from './grants.js';
import { accountRouter, collectShellInbox, createIdentityVault, type IdentityVault } from './account.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import { CATALOGUE } from '../shared/catalogue.js';
import { isModulePath } from '../shared/summary.js';
import type { PanePlacement } from '../shared/types.js';

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
}


export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  auth: AuthConfig;
  /** The modules in this stack. */
  peers: PeerClient;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional Platform Services integration; defaults to a no-op (standalone). */
  platform?: PlatformHooks;
  verifyLogin?: LoginVerifier;
  /**
   * Asks PS-01 whether a signed-in session may go on (sso.ts:
   * buildSessionCheck). Null — standalone — keeps sessions until they expire
   * or are signed out.
   */
  checkSession?: SessionCheck | null;
  /**
   * Which credentials this deployment accepts, served as-is from
   * GET /api/auth-mode. Defaults to this module's own — the standalone case.
   *
   * It answers a second question too, which is why there is no separate flag
   * for it: with no identity provider this module has exactly ONE account that
   * can authenticate — `auth.ts` compares the submitted username against the
   * single configured ADMIN_USERNAME — so every operator is literally the same
   * actor. Boards key on that actor, and so does the identity the shell asserts
   * when it hands off or runs an action.
   *
   * Nothing is broken by it, and the isolation is real code either way
   * (`getBoard` filters on owner). But "shared board" and "your colleague's
   * name on your invoice" are surprises worth stating out loud rather than
   * leaving to be discovered, so `/api/catalogue` reports it and the board
   * says so. Both facts come from `loginMode` because they are the same fact.
   */
  loginMode?: LoginMode;
  /**
   * What each signed-in person may do in the OTHER modules (`grants.ts`).
   * Defaults to an in-memory store sized to this shell's session lifetime.
   */
  grants?: Grants;
  /** PS-01, for the account page (server/account.ts); null = local sign-in. */
  identityUrl?: string | null;
  /** Who may ask this module for something (PEER_CALLERS): the operator, for a person's data. */
  serviceToken?: PeerTokens;
  /** PS-03 and the stack's service token, for notifications to people. */
  notification?: { url: string; serviceToken: string } | null;
  /** Held PS-01 tokens, for account changes made through this shell. */
  vault?: IdentityVault;
}

export function createApp({
  db,
  hardening,
  auth,
  peers,
  staticDir,
  platform = noopPlatform,
  verifyLogin = nullVerifier, checkSession = null,
  loginMode = LOCAL_LOGIN,
  grants = createGrants({ sso: loginMode.sso, ttlMs: auth.ttlHours * 3600_000 }),
  identityUrl = null,
  serviceToken,
  notification = null,
  vault = createIdentityVault(),
}: AppOptions): express.Express {
  const app = express();
  // Sessions are rows in this module's database, so they can be ended (auth.ts).
  const sessions = openSessions(db, auth, checkSession);

  if (hardening) {
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  app.use(express.json({ limit: '1mb' }));

  // ── Public routes ────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  /**
   * Readiness: this module's own database is reachable and its schema is in
   * place. Deliberately says nothing about the peers.
   *
   * A Workspace whose peers are down is a Workspace with unavailable widgets,
   * not an unhealthy service — and reporting otherwise would make one sick
   * module take the dashboard out of the load balancer during exactly the
   * incident someone opens the dashboard to understand.
   */
  // Readiness, in the shape every other package answers in: `ready`, not `ok`.
  // `ok` is what /api/health says; this endpoint is a different question and
  // the stack reads the answer. `deploy/smoke-stack.mjs` — the pre-flight an
  // operator is told to run before the first `docker compose up` — asserts
  // `body.ready === true`, so this module could never pass it, and any stack
  // that included a shell failed its own smoke check for a reason that had
  // nothing to do with the stack.
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT COUNT(*) FROM boards').get();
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
    const { username, password, otp } = body(req);
    const verdict = await verifyLogin(username, password, otp, deviceOf(req));
    if (verdict === null) {
      if (!checkCredentials(auth, username, password)) throw new DomainError(401, 'Invalid credentials');
    } else if (!verdict.ok) {
      // A second factor on the account: the form shows the code field on
      // `is required`, and says the code was wrong on `is invalid`.
      if (typeof verdict.reason === 'string' && verdict.reason.startsWith('otp_')) {
        res.status(401).json(secondFactorAnswer(verdict));
        return;
      }
      throw new DomainError(verdict.reason === 'unavailable' ? 503 : 401, 'Invalid credentials');
    }
    const actor = verdict?.ok ? verdict.actor : (username as string);
    // Keep the PS-01 token this login was validated with: PS-07 gates its reads
    // behind a principal, so the activity feed is read AS this person, with
    // their authority rather than a borrowed admin account. Standalone there is
    // no such token and the feed is simply empty.

    // The level rides in the session next to the actor: the local admin manages,
    // a PS-01 identity gets what its module permissions grant.
    const access = verdict !== null && verdict.ok ? verdict.access : 'manage';
    // And what they may do everywhere else, for the panes and actions that sign
    // them into other modules (grants.ts).
    if (verdict?.ok) grants.remember(actor, verdict.permissions);
    // For the account page: changes there are made with the person's own token.
    if (verdict?.ok && verdict.identityToken) vault.remember(actor, verdict.identityToken);
    res.setHeader('Set-Cookie', sessionCookie(auth, sessions.create(actor, access, verdict?.ok ? { kind: 'token', token: verdict.identityToken } : null)));
    res.json({ ok: true, username: actor, access, ...(verdict?.ok && verdict.recoveryCodes ? { recovery_codes: verdict.recoveryCodes } : {}) });
  });

  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  // ── Everything below requires a valid session ────────────────────────
  // Writes from pages of another origin are refused there (auth.ts:
  // crossSiteWrite); the operator's CORS allow-list names the exceptions.
  app.use('/api', requireAuth(sessions, { allowedOrigins: hardening?.corsOrigins ?? [] }));
  // Sign out everywhere; who is signed in, and ending their sessions (manage).
  app.use('/api', sessionRoutes(sessions));

  // The person's account, notifications and what waits for them (server/account.ts).
  app.use(
    '/api',
    accountRouter({
      identity: identityUrl ? { url: identityUrl } : null,
      notification,
      vault,
      relink: (res, token) => sessions.relink(res.locals.sessionId as string, token),
      actorOf: (res) => actorOf(res, auth),
      inbox: (actor, language) =>
        collectShellInbox(
          actor,
          CATALOGUE.filter((entry) => entry.id !== 'mod-16-mosaic' && peers.has(entry.id)),
          (who, moduleId) => grants.levelFor(who, moduleId),
          (moduleId, who, access) => peers.inbox(moduleId, who, access, language),
        ),
    }),
  );

  app.post('/api/logout', (_req, res) => {
    // This module holds no credential for anybody — a pane's frame carries the
    // module's OWN cookie, minted by that module from a single-use ticket and
    // never seen by this one. What it does hold is what the person may do in
    // each module (grants.ts), and that goes with them — unless they are still
    // signed in on another device, which opens its panes by the same.
    const actor = actorOf(res, auth);
    endSession(sessions, res);
    if (!sessions.live().some((s) => s.actor === actor)) {
      grants.forget(actor);
      vault.forget(actor);
    }
    res.json({ ok: true });
  });

  app.get('/api/me', (_req, res) => {
    res.json({ username: actorOf(res, auth), access: accessOf(res) });
  });

  // ── The catalogue: what this stack contains ──────────────────────────
  app.get('/api/catalogue', (_req, res) => {
    res.json({
      modules: peers.statuses(),
      identity_configured: loginMode.sso,
    });
  });

  // ── Boards ───────────────────────────────────────────────────────────
  app.get('/api/boards', (_req, res) => {
    const owner = actorOf(res, auth);
    const boards = ensureBoards(db, owner);
    res.json({ boards, preferences: readPreferences(db, owner) });
  });

  app.post('/api/boards', (req, res) => {
    res.status(201).json(createBoard(db, actorOf(res, auth), body(req).name));
  });

  app.get('/api/boards/:id', (req, res) => {
    res.json(getBoard(db, actorOf(res, auth), Number(req.params.id)));
  });

  app.put('/api/boards/:id', (req, res) => {
    res.json(renameBoard(db, actorOf(res, auth), Number(req.params.id), body(req).name));
  });

  app.delete('/api/boards/:id', (req, res) => {
    deleteBoard(db, actorOf(res, auth), Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/boards/:id/active', (req, res) => {
    writeActiveBoard(db, actorOf(res, auth), Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/boards/:id/panes', (req, res) => {
    const actor = actorOf(res, auth);
    const pane = addPane(db, actor, Number(req.params.id), body(req) as never);
    void platform.audit({
      actor,
      action: 'mosaic.pane_added',
      resource: `mod-16-mosaic:board/${req.params.id}`,
      metadata: { module: pane.module_id },
    });
    res.status(201).json(pane);
  });

  app.delete('/api/boards/:id/panes/:paneId', (req, res) => {
    deletePane(db, actorOf(res, auth), Number(req.params.id), Number(req.params.paneId));
    res.json({ ok: true });
  });

  app.put('/api/boards/:id/layout', (req, res) => {
    const placements = body(req).panes;
    if (!Array.isArray(placements)) {
      throw new DomainError(422, 'Validation failed', [{ field: 'panes', message: 'panes must be an array' }]);
    }
    res.json(placePanes(db, actorOf(res, auth), Number(req.params.id), placements as PanePlacement[]));
  });

  app.get('/api/embed/:moduleId', async (req, res) => {
    const moduleId = req.params.moduleId;
    // A pane opens the module's front door; what waits for a person, or was
    // notified, opens the record (docs/SHELL-CONTRACT.md). Here the path becomes
    // an address the browser follows, so it is checked again.
    const path = typeof req.query.path === 'string' && req.query.path !== '' ? req.query.path : '/';
    if (!isModulePath(path)) throw new DomainError(422, 'path must be module-relative');
    // The level PS-01 grants this person on THAT module, never this shell's own.
    const level = grants.levelFor(actorOf(res, auth), moduleId);
    if (!level.ok) throw new DomainError(409, level.problem);
    const result = await peers.handoff(moduleId, actorOf(res, auth), path, level.access);
    if (!result.ok) throw new DomainError(409, result.problem);
    res.json({ url: result.url });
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

  // ── Error mapping ────────────────────────────────────────────────────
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

/** Exported so a test can assert the catalogue and the peer map agree. */
export { CATALOGUE };
