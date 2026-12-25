import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { requestError } from './request-errors.js';
import type Database from 'better-sqlite3';
import { RUN_STATUSES, type FieldError, type RunStatus } from '../shared/types.js';
import {
  accessOf,
  actorOf,
  checkCredentials,
  clearedCookie,
  COOKIE_NAME,
  endSession,
  openSessions,
  requireAuth,
  revokeCookie,
  sessionCookie,
  sessionRoutes,
  type AuthConfig,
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
import { noopPlatform, type PlatformHooks } from './platform.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import {
  adoptAgent,
  agentHistory,
  createAgent,
  DomainError,
  executionsOf,
  executionView,
  getAgent,
  listAgents,
  setVisibility,
  updateAgent,
  updateExecution,
  validateDefinition,
  withdrawAgent,
  runnableBy,
} from './agents.js';
import { cancelRun, createRunner, isPaused, resumeRun, executionCostThisMonth, getRun, lastRunOf, listRuns, queueRun, type Runner, type ToolHost } from './runs.js';
import { listRunFiles, runFile, sendRunFile } from './run-files.js';
import { EXECUTION_FILE_UPLOAD, mountExecutionFiles } from './execution-files.js';
import { changesSince, deleteReport, getReport, keepReport, listReports, previousInSeries, shareReport } from './reports.js';
import { demoGateway, type ModelGateway } from './ai.js';
import type { Connectors } from './connectors.js';
import { combineHosts, type External } from './external.js';
import { mountConnectorAdmin, type ConnectorApi } from './connector-admin.js';
import { mountProposals } from './proposals.js';
import { mountScreens, type ScreenApi } from './screens.js';
import { mountAgentModules } from './agent-modules.js';
import { MODULE_SLUGS } from './config.js';
import { interviewTurn } from './interview.js';
import { executionRow } from './agents.js';
import { inboxHandler } from './inbox.js';
import { collectInbox } from './inbox-rules.js';
import { MODULE_SLUG as INBOX_MODULE, accessPolicy } from './access.js';
import { mountMcp } from './mcp.js';
import { mountStack, type StackOptions } from './stack.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';
import { MODULE_LABELS } from '../shared/module-labels.js';
import { eventCatalogue, personLeftOf, receiveEvent } from './events.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function idParam(req: Request, what = 'Not found'): number {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, what);
  return n;
}

function page(query: Record<string, unknown>): { limit: number; offset: number } {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail([{ field: 'limit', message: 'limit must be 1-200' }]);
  if (!Number.isInteger(offset) || offset < 0) fail([{ field: 'offset', message: 'offset must be 0 or more' }]);
  return { limit, offset };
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
   * The stack's peer token (PLATFORM_SERVICE_TOKEN). When set, it is the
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
  /** MCP_ALLOWED (server/mcp.ts). Default true: the admin decides in the screen. */
  mcpAllowed?: boolean;
  /** Where models come from: PS-04 (server/ai.ts), or the demo model when there is none. */
  gateway?: ModelGateway;
  /** The connectors' actions (server/runs.ts: ToolHost). None by default. */
  tools?: ToolHost;
  /** The 0815 modules as actions (server/connectors.ts); null without PS-01 or module URLs. */
  connectors?: Connectors | null;
  /** The background runner; built here from the gateway when not given. */
  runner?: Runner;
  /** PS-13's live view for the browser connector (server/screens.ts); null without BROWSER_URL. */
  screens?: ScreenApi | null;
  /** Approved connectors outside the stack (server/external.ts, PS-05); null without INTEGRATION_URL. */
  external?: External | null;
  /** PS-05 for the connectors screen (server/connector-admin.ts); null without INTEGRATION_URL. */
  connectorApi?: ConnectorApi | null;
  /** The stack's one MCP address (server/stack.ts); without it /mcp/stack answers 404. */
  stack?: Omit<StackOptions, 'db' | 'allowed' | 'audit' | 'ownInbox'> | null;
  /**
   * Whether events can start agents (server/events.ts): PS-02 is wired and
   * this module's address for its deliveries is known. False — the default —
   * refuses the schedule kind `event` instead of saving one that never fires.
   */
  events?: boolean;
}

export function createApp({ db, hardening, auth, staticDir, platform = noopPlatform, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [], mcpAllowed = true, gateway = demoGateway, tools, connectors: moduleConnectors = null, external = null, connectorApi = null, screens = null, runner: givenRunner, stack = null, events = false }: AppOptions): express.Express {
  // The 0815 modules and the approved outside connectors, as one set of actions.
  const connectors = combineHosts(moduleConnectors, external, MODULE_SLUGS);
  const app = express();
  // Sessions are rows in this module's database, so they can be ended (auth.ts).
  const sessions = openSessions(db, auth, checkSession);
  const handoff = shellOrigins.length > 0 ? createHandoff(sessions) : null;
  const runner = givenRunner ?? createRunner({ db, gateway, tools: tools ?? connectors ?? undefined, check: checkSession });

  // Transport hardening: security headers, a default-deny CORS policy and
  // per-IP rate limits. Mounted only when a config is passed — index.ts always
  // passes one, tests do not, so suites stay unthrottled and deterministic.
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  // PS-02 delivers events here, signed per type (server/events.ts). Before the
  // JSON parser: the signature is over the bytes as sent, not a re-encoding.
  // Outside /api on purpose — no session, no level: the signature is the credential.
  app.post('/hooks/ps-02', express.text({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const signature = typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : undefined;
    const raw = typeof req.body === 'string' ? req.body : '';
    const left = personLeftOf(db, raw, signature);
    if (left !== null) {
      // Someone left: what was remembered for them goes now. A PS-05 failure
      // answers 502, so PS-02 delivers again later rather than forgetting.
      if (!connectorApi) return void res.json({ forgotten: 0 });
      let deleted: number;
      try {
        ({ deleted } = await connectorApi.forgetAllBrowserSignIns(left));
      } catch (err) {
        throw new DomainError(502, `PS-05 did not delete the sign-ins: ${(err as Error).message}`);
      }
      void platform.audit({ actor: 'ps-01', action: 'browser.sign_ins_forgotten', resource: `person:${left}`, metadata: { reason: 'person_left', deleted } });
      return void res.json({ forgotten: deleted });
    }
    res.json(receiveEvent(db, raw, signature));
  });
  // A file for the agent to upload is larger; its route parses it, after sign-in.
  const json = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.method === 'POST' && EXECUTION_FILE_UPLOAD.test(req.path) ? next() : json(req, res, next)));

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
    const { username, password, otp } = body(req);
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
  function requireServiceToken(req: Request, scope: PeerScope): void {
    if (!peerMay(serviceToken, req.headers['x-service-token'], scope)) {
      throw new DomainError(401, 'Service token required');
    }
  }

  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

  // What this module looks like on a shell's board (shared/summary.ts).
  // What waits for one person here — for a shell's badge and "Waiting for
  // you" page (server/inbox.ts, shared/summary.ts). The stack token only.
  app.get('/api/inbox', inboxHandler(serviceToken, INBOX_MODULE, (person, level) => collectInbox(db, person, level)));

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
        requireServiceToken(req, 'read');
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>)));
  });

  // ── Shell handoff ────────────────────────────────────────────────────
  // Mounted only when the operator named a shell in SHELL_ORIGIN, so a
  // standalone module has no such surface at all. See handoff.ts for why the
  // destination is signed into the ticket rather than passed alongside it.
  if (handoff) {
    app.post('/api/session/handoff', (req, res) => {
      requireServiceToken(req, 'session');
      const { actor, path, access } = body(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') throw new DomainError(422, 'actor is required');
      const target = path === undefined ? '/' : path;
      if (!isRedeemPath(target)) throw new DomainError(422, 'path must be module-relative');
      if (level === null) throw new DomainError(422, 'access must be view, edit or manage');
      res.json(handoff.issue(actor.trim(), target, Date.now(), level));
    });

    app.post('/api/session/issue', (req, res) => {
      requireServiceToken(req, 'session');
      const { actor, access } = body(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') throw new DomainError(422, 'actor is required');
      if (level === null) throw new DomainError(422, 'access must be view, edit or manage');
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
  // AI assistants over MCP (server/mcp.ts): /mcp brings its own key check, the
  // screen routes under /api/mcp sit behind the gate above.
  mountMcp(app, { db, sessions, cookieName: COOKIE_NAME, policy: accessPolicy, tools: MCP_TOOLS, server: MCP_SERVER, allowed: mcpAllowed, check: checkSession, audit: (e) => platform.audit(e) });
  // The stack's one address (server/stack.ts): its own OAuth check, screen routes behind the gate.
  mountConnectorAdmin(app, { api: connectorApi, auth, platform });
  // What agents propose to change, decided by their person (server/proposals.ts).
  const host = tools ?? connectors;
  mountProposals(app, { db, auth, platform, executor: host?.execute ? { execute: host.execute.bind(host) } : null });
  // Giving a paused run's browser back, or answering its question, lets it go on.
  mountScreens(app, { db, api: screens, signIns: connectorApi, auth, platform, answered: (runId, person) => void (isPaused(db, runId) && goOn(runId, person)) });
  mountExecutionFiles(app, { db, auth, platform });
  mountAgentModules(app, { db, modules: moduleConnectors?.links ?? [], auth, platform, changed: () => connectors?.refresh() });
  mountStack(app, {
    modules: [],
    publicUrl: null,
    authorizationServer: null,
    org: null,
    verify: null,
    grants: null,
    delegator: null,
    secret: auth.secret,
    ...stack,
    db,
    allowed: mcpAllowed,
    audit: (e) => platform.audit(e),
    ownInbox: { slug: INBOX_MODULE, label: MODULE_LABELS[INBOX_MODULE], collect: (person, level) => collectInbox(db, person, level) },
  });

  app.post('/api/logout', (_req, res) => {
    endSession(sessions, res);
    res.json({ ok: true });
  });

  app.get('/api/me', (_req, res) => {
    res.json({ username: actorOf(res, auth), access: accessOf(res) });
  });

  // ── Models ───────────────────────────────────────────────────────────
  // What an agent may run on: the models the admin approved in PS-04, or the
  // demo model when there is no PS-04. Read fresh, so a withdrawn model is gone.
  const knownModels = async (): Promise<Set<number>> => new Set((await gateway.models()).map((m) => m.id));
  const tiersOf = async () => (gateway.tiers ? await gateway.tiers() : []);
  const knownTiers = async (): Promise<Set<string>> => new Set((await tiersOf()).map((t) => t.tier));

  app.get('/api/models', async (_req, res) => {
    try {
      res.json({ models: await gateway.models(), tiers: await tiersOf(), demo: !gateway.real });
    } catch (err) {
      throw new DomainError(502, `The AI platform could not list its models: ${(err as Error).message}`);
    }
  });

  // ── Actions: what the person may give an agent ──────────────────────
  // Asked of the modules themselves, with the person's delegation: what a
  // module does not offer this person does not appear.
  const actionsOf = async (person: string) => (connectors ? connectors.catalogue(person) : { actions: [], problems: [] });
  app.get('/api/actions', async (_req, res) => {
    const { actions, problems } = await actionsOf(actorOf(res, auth));
    res.json({ available: connectors !== null, actions, problems });
  });
  const knownActions = async (res: express.Response, input: Record<string, unknown>): Promise<Set<string>> =>
    Array.isArray(input.tools) && input.tools.length > 0 ? new Set((await actionsOf(actorOf(res, auth))).actions.map((a) => a.name)) : new Set();

  // ── The interview: a draft of the form, never a saved agent ──────────
  app.post('/api/interview', async (req, res) => {
    const b = body(req);
    const models = await gateway.models();
    const model = typeof b.model_id === 'number' ? models.find((m) => m.id === b.model_id) : models[0];
    if (!model) fail([{ field: 'model_id', message: 'must be one of the approved models' }]);
    const person = actorOf(res, auth);
    const firstAgent = listAgents(db, person, accessOf(res), 'mine').length === 0;
    const answer = await interviewTurn({ gateway, modelId: model!.id, person, messages: b.messages, actions: (await actionsOf(person)).actions, firstAgent });
    res.json({ ...answer, model: { id: model!.id, label: model!.label }, first_agent: firstAgent });
  });

  // ── Agents ───────────────────────────────────────────────────────────
  // Nothing here checks a level: `requireAuth` held the request against
  // server/access.ts; who owns which row, server/ownership.ts decides.
  app.get('/api/agents', (req, res) => {
    const scope = req.query.scope === 'catalogue' ? 'catalogue' : req.query.scope === 'all' ? 'all' : 'mine';
    if (scope === 'all' && accessOf(res) !== 'manage') throw new DomainError(403, 'Seeing every agent needs manage');
    res.json({ agents: listAgents(db, actorOf(res, auth), accessOf(res), scope) });
  });

  app.get('/api/agents/:id', (req, res) => {
    const agent = getAgent(db, idParam(req, 'Agent not found'), actorOf(res, auth), accessOf(res));
    res.json({ agent, history: agent.owner === actorOf(res, auth) || accessOf(res) === 'manage' ? agentHistory(db, agent.id) : [] });
  });

  // The form is the confirmation: what is saved is what the person sent
  // here, checked — never what an interview proposed (invariant 9).
  // An event schedule without PS-02 would be saved and never fire: refused, with the reason.
  const eventsOn = (schedule: unknown, field: string) => {
    if (!events && (schedule as { kind?: unknown } | undefined)?.kind === 'event') {
      fail([{ field: `${field}.kind`, message: 'Starting agents by an event needs the workflow engine (PS-02) in this stack' }]);
    }
  };
  app.get('/api/events', (_req, res) => {
    res.json(eventCatalogue(events));
  });

  app.post('/api/agents', async (req, res) => {
    eventsOn(body(req).default_schedule, 'default_schedule');
    const def = validateDefinition(body(req), await knownModels(), await knownActions(res, body(req)), await knownTiers());
    const { agent, execution } = createAgent(db, def, actorOf(res, auth));
    void platform.audit({ actor: actorOf(res, auth), action: 'agent.created', resource: `agent:${agent.id}`, after: agent });
    res.status(201).json({ agent, execution });
  });

  app.put('/api/agents/:id', async (req, res) => {
    const id = idParam(req, 'Agent not found');
    eventsOn(body(req).default_schedule, 'default_schedule');
    const def = validateDefinition(body(req), await knownModels(), await knownActions(res, body(req)), await knownTiers());
    const agent = updateAgent(db, id, def, actorOf(res, auth), accessOf(res));
    void platform.audit({ actor: actorOf(res, auth), action: 'agent.changed', resource: `agent:${id}`, after: agent });
    res.json({ agent });
  });

  for (const [path, visibility] of [['publish', 'published'], ['unpublish', 'private']] as const) {
    app.post(`/api/agents/:id/${path}`, (req, res) => {
      const agent = setVisibility(db, idParam(req, 'Agent not found'), visibility, actorOf(res, auth), accessOf(res));
      void platform.audit({ actor: actorOf(res, auth), action: `agent.${visibility}`, resource: `agent:${agent.id}` });
      res.json({ agent });
    });
  }

  app.post('/api/agents/:id/withdraw', (req, res) => {
    const reason = typeof body(req).reason === 'string' ? (body(req).reason as string).trim().slice(0, 500) : '';
    if (reason === '') fail([{ field: 'reason', message: 'Say why — the owner reads it' }]);
    const agent = withdrawAgent(db, idParam(req, 'Agent not found'), actorOf(res, auth), reason);
    void platform.audit({ actor: actorOf(res, auth), action: 'agent.withdrawn', resource: `agent:${agent.id}`, metadata: { reason } });
    res.json({ agent });
  });

  app.post('/api/agents/:id/use', (req, res) => {
    const execution = adoptAgent(db, idParam(req, 'Agent not found'), actorOf(res, auth), accessOf(res));
    res.status(201).json({ execution });
  });

  // ── Executions: one's own use of an agent ───────────────────────────
  const view = (e: ReturnType<typeof executionRow>) =>
    executionView(db, e, (id) => lastRunOf(db, id), (id) => executionCostThisMonth(db, id));

  app.get('/api/executions', (_req, res) => {
    res.json({ executions: executionsOf(db, actorOf(res, auth)).map((e) => view(executionRow(db, e.id))) });
  });

  app.patch('/api/executions/:id', (req, res) => {
    eventsOn(body(req).schedule, 'schedule');
    const execution = updateExecution(db, idParam(req, 'Execution not found'), body(req), actorOf(res, auth), accessOf(res));
    res.json({ execution: execution.person === actorOf(res, auth) ? view(executionRow(db, execution.id)) : execution });
  });

  // Answers at once with the queued run; the runner works in the background.
  app.post('/api/executions/:id/run', (req, res) => {
    const execution = executionRow(db, idParam(req, 'Execution not found'));
    if (execution.person !== actorOf(res, auth)) throw new DomainError(404, 'Execution not found');
    if (!runnableBy(db, execution.agent_id, execution.person)) throw new DomainError(409, 'The agent is no longer in the catalogue');
    const run = queueRun(db, execution.id, body(req).trial === true ? 'trial' : 'manual', null, actorOf(res, auth))!;
    void runner.drain();
    res.status(202).json({ run });
  });

  // ── Runs ─────────────────────────────────────────────────────────────
  app.get('/api/runs', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const status = typeof q.status === 'string' ? q.status : undefined;
    if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status)) fail([{ field: 'status', message: `status must be one of ${RUN_STATUSES.join(', ')}` }]);
    const executionId = q.execution === undefined ? undefined : Number(q.execution);
    const p = page(q);
    res.json({ ...listRuns(db, actorOf(res, auth), { executionId, status: status as RunStatus | undefined, ...p }), ...p });
  });

  app.get('/api/runs/:id', (req, res) => {
    res.json({ run: getRun(db, idParam(req, 'Run not found'), actorOf(res, auth)) });
  });

  app.post('/api/runs/:id/cancel', async (req, res) => {
    const { was_paused, ...run } = cancelRun(db, idParam(req, 'Run not found'), actorOf(res, auth));
    // A paused run still holds its browser; the runner is not there to close it.
    const host = tools ?? connectors;
    if (was_paused && host?.finish) await host.finish({ person: run.person, executionId: run.execution_id, runId: run.id, agentId: run.agent_id, companyData: false }).catch(() => undefined);
    res.json({ run });
  });

  // A paused run goes on where it stopped (server/pauses.ts).
  const goOn = (runId: number, person: string) => {
    const run = resumeRun(db, runId, person);
    void runner.drain();
    return run;
  };
  app.post('/api/runs/:id/resume', (req, res) => {
    res.json({ run: goOn(idParam(req, 'Run not found'), actorOf(res, auth)) });
  });

  // ── Reports ──────────────────────────────────────────────────────────
  app.get('/api/reports', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const p = page(q);
    res.json({
      ...listReports(db, actorOf(res, auth), {
        agentId: q.agent === undefined ? undefined : Number(q.agent),
        query: typeof q.q === 'string' && q.q.trim() !== '' ? q.q.trim().slice(0, 200) : undefined,
        mineOnly: q.mine === 'true',
        ...p,
      }),
      ...p,
    });
  });

  // The newest visible report, whole — what an assistant asks for ("what did
  // my morning agent say?"). Optionally of one agent; null when there is none.
  app.get('/api/reports/latest', (req, res) => {
    const agent = req.query.agent === undefined ? undefined : Number(req.query.agent);
    if (agent !== undefined && !(Number.isInteger(agent) && agent > 0)) fail([{ field: 'agent', message: 'agent must be an id' }]);
    const [newest] = listReports(db, actorOf(res, auth), { agentId: agent, limit: 1, offset: 0 }).reports;
    res.json({ report: newest ? getReport(db, newest.id, actorOf(res, auth)) : null });
  });

  app.get('/api/reports/:id', (req, res) => {
    const report = getReport(db, idParam(req, 'Report not found'), actorOf(res, auth));
    const previous = previousInSeries(db, report, actorOf(res, auth));
    res.json({
      report: { ...report, files: listRunFiles(db, report.run_id) },
      previous: previous ? { id: previous.id, created_at: previous.created_at, changes: changesSince(previous.content, report.content) } : null,
    });
  });

  // A downloaded file: for whoever may see the report (or the run, below),
  // only ever as a download (server/run-files.ts).
  const fileOf = (runId: number, req: Request) => {
    const id = Number(req.params.fid);
    const file = Number.isInteger(id) && id > 0 ? runFile(db, runId, id) : null;
    if (!file) throw new DomainError(404, 'File not found');
    return file;
  };
  app.get('/api/reports/:id/files/:fid', (req, res) => {
    const report = getReport(db, idParam(req, 'Report not found'), actorOf(res, auth));
    sendRunFile(res, fileOf(report.run_id, req));
  });
  app.get('/api/runs/:id/files/:fid', (req, res) => {
    const run = getRun(db, idParam(req, 'Run not found'), actorOf(res, auth));
    sendRunFile(res, fileOf(run.id, req));
  });

  app.post('/api/reports/:id/share', (req, res) => {
    const report = shareReport(db, idParam(req, 'Report not found'), body(req), actorOf(res, auth));
    void platform.audit({ actor: actorOf(res, auth), action: 'report.shared', resource: `report:${report.id}`, metadata: { visibility: report.visibility, shared_with: report.shared_with } });
    res.json({ report });
  });

  app.post('/api/reports/:id/keep', (req, res) => {
    res.json({ report: keepReport(db, idParam(req, 'Report not found'), body(req).kept !== false, actorOf(res, auth)) });
  });

  app.delete('/api/reports/:id', (req, res) => {
    const gone = deleteReport(db, idParam(req, 'Report not found'), actorOf(res, auth), accessOf(res));
    void platform.audit({ actor: actorOf(res, auth), action: 'report.deleted', resource: `report:${gone.id}`, metadata: { owner: gone.owner, title: gone.title } });
    res.json({ ok: true });
  });

  // ── Static client (production build) ─────────────────────────────────
  if (staticDir) {
    app.use(express.static(staticDir));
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
