import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { isCalendarDay, requestError } from './request-errors.js';
import type Database from 'better-sqlite3';
import { EMPLOYEE_STATUSES, type Employee, type EmployeeDetail, type EmployeeStatus, type FieldError } from '../shared/types.js';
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
import { directoryCsv } from './csv.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import { pageOr422 } from './paging.js';
import { decideRequest, employeeOf, eraseEmployee, erasePrivate, listRequests, ownProfile, maySeePrivate, privateOf, requestChange, requireOwn, updateOwnProfile, updatePrivateByHr, withdrawRequest, changesOf } from './profile.js';
import { correctLastDay, employmentHistory, maySeeLastDay, offboardEmployee, reactivateEmployee, tellAgain } from './leaving.js';
import { reportOf, tellSoon } from './time-tracking.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import {
  createDepartment,
  createEmployee,
  deleteDepartment,
  DomainError,
  employeeDetail,
  getDepartment,
  listDepartments,
  listEmployees,
  listEmployeesPage,
  listLocations,
  onboardingLists,
  orgChart,
  setOnboardingFlags,
  todayIso,
  updateDepartment,
  updateEmployee,
  type DepartmentInput,
  type EmployeeInput,
} from './directory.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function reqText(raw: unknown, field: string, errors: FieldError[], maxLength = 120): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '' || value.length > maxLength) {
    errors.push({ field, message: `${field} is required (max ${maxLength} characters)` });
  }
  return value;
}

function optText(raw: unknown, field: string, errors: FieldError[], maxLength = 120): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    errors.push({ field, message: `${field} must be a string` });
    return null;
  }
  const value = raw.trim();
  if (value === '') return null;
  if (value.length > maxLength) {
    errors.push({ field, message: `${field} must be at most ${maxLength} characters` });
  }
  return value;
}

function optId(raw: unknown, field: string, errors: FieldError[]): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    errors.push({ field, message: `${field} must be a positive integer id` });
    return null;
  }
  return n;
}

function reqDate(raw: unknown, field: string, errors: FieldError[]): string {
  if (!isCalendarDay(raw)) {
    errors.push({ field, message: `${field} must be a date in YYYY-MM-DD format` });
    return '';
  }
  return raw;
}

function validateDepartment(input: Record<string, unknown>): DepartmentInput {
  const errors: FieldError[] = [];
  const name = reqText(input.name, 'name', errors);
  const rawCode = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
  if (!/^[A-Z0-9][A-Z0-9-]{1,11}$/.test(rawCode)) {
    errors.push({ field: 'code', message: 'code must be 2–12 characters (letters, digits, dashes)' });
  }
  const parentId = optId(input.parent_id, 'parent_id', errors);
  if (errors.length > 0) fail(errors);
  return { name, code: rawCode, parentId };
}

function validateEmployee(input: Record<string, unknown>): EmployeeInput {
  const errors: FieldError[] = [];
  const name = reqText(input.name, 'name', errors);
  const email = reqText(input.email, 'email', errors, 160);
  if (email !== '' && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
    errors.push({ field: 'email', message: 'email must look like an email address' });
  }
  const jobTitle = reqText(input.job_title, 'job_title', errors);
  const departmentId = optId(input.department_id, 'department_id', errors);
  if (departmentId === null) errors.push({ field: 'department_id', message: 'department_id is required' });
  const managerId = optId(input.manager_id, 'manager_id', errors);
  const phone = optText(input.phone, 'phone', errors, 40);
  const location = optText(input.location, 'location', errors, 80);
  const startDate = reqDate(input.start_date, 'start_date', errors);
  if (errors.length > 0) fail(errors);
  return { name, email, jobTitle, departmentId: departmentId!, managerId, phone, location, startDate };
}

function optBool(raw: unknown, field: string, errors: FieldError[]): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    errors.push({ field, message: `${field} must be a boolean` });
    return undefined;
  }
  return raw;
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
  /** MCP_ALLOWED (server/mcp.ts). Default true: the admin decides in the screen. */
  mcpAllowed?: boolean;
}

// AI assistants over MCP (server/mcp.ts); the tools are this module's own.
import { mountMcp } from './mcp.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';
import { accessPolicy as mcpPolicy } from './access.js';
import { COOKIE_NAME as MCP_COOKIE } from './auth.js';

export function createApp({ db, hardening, auth, staticDir, platform = noopPlatform, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [], mcpAllowed = true }: AppOptions): express.Express {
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

  // What this module looks like on a shell's board (shared/summary.ts).
  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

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
  mountMcp(app, { db, sessions, cookieName: MCP_COOKIE, policy: mcpPolicy, tools: MCP_TOOLS, server: MCP_SERVER, allowed: mcpAllowed, check: checkSession, audit: (e) => platform.audit(e) });

  app.post('/api/logout', (_req, res) => {
    endSession(sessions, res);
    res.json({ ok: true });
  });

  app.get('/api/me', (_req, res) => {
    const actor = actorOf(res, auth);
    res.json({ username: actor, access: accessOf(res), employee_id: employeeOf(db, actor) });
  });

  // ── Departments ──────────────────────────────────────────────────────
  app.get('/api/departments', (_req, res) => {
    res.json({ departments: listDepartments(db) });
  });

  app.post('/api/departments', (req, res) => {
    const id = createDepartment(db, validateDepartment(body(req)));
    res.status(201).json(getDepartment(db, id));
  });

  app.get('/api/departments/:id', (req, res) => {
    res.json(getDepartment(db, Number(req.params.id)));
  });

  app.put('/api/departments/:id', (req, res) => {
    updateDepartment(db, Number(req.params.id), validateDepartment(body(req)));
    res.json(getDepartment(db, Number(req.params.id)));
  });

  app.delete('/api/departments/:id', (req, res) => {
    deleteDepartment(db, Number(req.params.id));
    res.json({ ok: true });
  });

  // ── Employees / directory ────────────────────────────────────────────
  function filtersFrom(req: Request) {
    const errors: FieldError[] = [];
    const rawStatus = typeof req.query.status === 'string' && req.query.status !== '' ? req.query.status : undefined;
    if (rawStatus && !(EMPLOYEE_STATUSES as readonly string[]).includes(rawStatus)) {
      errors.push({ field: 'status', message: `status must be one of: ${EMPLOYEE_STATUSES.join(', ')}` });
    }
    const departmentId =
      typeof req.query.department === 'string' && req.query.department !== ''
        ? optId(req.query.department, 'department', errors) ?? undefined
        : undefined;
    if (errors.length > 0) fail(errors);
    return {
      search: typeof req.query.search === 'string' && req.query.search.trim() !== '' ? req.query.search.trim() : undefined,
      departmentId,
      location: typeof req.query.location === 'string' && req.query.location !== '' ? req.query.location : undefined,
      status: rawStatus as EmployeeStatus | undefined,
    };
  }

  /** A colleague's last day only once it has passed (server/leaving.ts: maySeeLastDay). */
  const shown = (res: Response) => {
    const access = accessOf(res);
    const own = employeeOf(db, actorOf(res, auth));
    return <T extends Employee>(e: T): T => (maySeeLastDay(access, own, e) ? e : { ...e, last_day: null });
  };
  /** The record as this person may see it; HR also what became of the last day. */
  const detailFor = (res: Response, id: number): EmployeeDetail => {
    const detail = shown(res)(employeeDetail(db, id));
    if (!maySeePrivate(accessOf(res))) return detail;
    return { ...detail, leaving: { history: employmentHistory(db, id), tells_time_tracking: platform.tellLastDay !== undefined, time_tracking: reportOf(db, id) } };
  };

  app.get('/api/employees', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    const { employees, total } = listEmployeesPage(db, filtersFrom(req), page);
    res.json({ employees: employees.map(shown(res)), total, ...page, today: todayIso() });
  });

  // Everyone who can be named as a manager, whole: a picker that only offered
  // the first page of the directory would make the rest unselectable. Light
  // rows of active people only — bounded by the headcount, not by history.
  app.get('/api/employees/options', (_req, res) => {
    res.json({
      employees: listEmployees(db, { status: 'active' }).map((e) => ({ id: e.id, name: e.name, job_title: e.job_title })),
    });
  });

  app.get('/api/locations', (_req, res) => {
    res.json({ locations: listLocations(db) });
  });

  // NOTE: registered before /api/employees/:id so "export.csv" never
  // matches as an id.
  app.get('/api/employees/export.csv', (req, res) => {
    const rows = listEmployees(db, filtersFrom(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="employee-directory.csv"');
    res.send(directoryCsv(rows));
  });

  app.post('/api/employees', (req, res) => {
    const id = createEmployee(db, validateEmployee(body(req)));
    void platform.audit({ actor: actorOf(res, auth), action: 'employee.created', resource: `employee:${id}` });
    res.status(201).json(detailFor(res, id));
  });

  app.get('/api/employees/:id', (req, res) => {
    res.json(detailFor(res, Number(req.params.id)));
  });

  app.put('/api/employees/:id', (req, res) => {
    updateEmployee(db, Number(req.params.id), validateEmployee(body(req)));
    res.json(detailFor(res, Number(req.params.id)));
  });

  // ── Leaving (server/leaving.ts) ──────────────────────────────────────
  // Each change is told to MOD-11 afterwards; its answer, or that there is
  // none yet, is in what comes back.
  const lastDayFrom = (req: Request, fallback?: string): string => {
    const raw = body(req).last_day;
    if (fallback !== undefined && (raw === undefined || raw === null || raw === '')) return fallback;
    const errors: FieldError[] = [];
    const day = reqDate(raw, 'last_day', errors);
    if (errors.length > 0) fail(errors);
    return day;
  };
  const changedLastDay = async (res: Response, id: number, action: string): Promise<void> => {
    void platform.audit({ actor: actorOf(res, auth), action, resource: `employee:${id}` });
    await tellSoon(db, platform, id);
    res.json(detailFor(res, id));
  };

  app.post('/api/employees/:id/offboard', async (req, res) => {
    const id = Number(req.params.id);
    offboardEmployee(db, id, lastDayFrom(req, todayIso()), actorOf(res, auth));
    await changedLastDay(res, id, 'employee.offboarded');
  });

  app.put('/api/employees/:id/last-day', async (req, res) => {
    const id = Number(req.params.id);
    if (!correctLastDay(db, id, lastDayFrom(req), actorOf(res, auth))) {
      res.json(detailFor(res, id));
      return;
    }
    await changedLastDay(res, id, 'employee.last_day_corrected');
  });

  app.post('/api/employees/:id/reactivate', async (req, res) => {
    const id = Number(req.params.id);
    reactivateEmployee(db, id, actorOf(res, auth));
    await changedLastDay(res, id, 'employee.reactivated');
  });

  app.post('/api/employees/:id/last-day/tell', async (req, res) => {
    const id = Number(req.params.id);
    if (!platform.tellLastDay) throw new DomainError(501, 'No time tracking is configured — set TIME_TRACKING_URL to tell MOD-11');
    tellAgain(db, id);
    await tellSoon(db, platform, id);
    res.json(detailFor(res, id));
  });

  app.post('/api/employees/:id/erase', (req, res) => {
    const id = Number(req.params.id);
    const actor = actorOf(res, auth);
    eraseEmployee(db, id, actor);
    void platform.audit({ actor, action: 'employee.erased', resource: `employee:${id}` });
    res.json(detailFor(res, id));
  });

  app.patch('/api/employees/:id/onboarding', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const patch = {
      account_created: optBool(input.account_created, 'account_created', errors),
      hardware_issued: optBool(input.hardware_issued, 'hardware_issued', errors),
      intro_meeting_booked: optBool(input.intro_meeting_booked, 'intro_meeting_booked', errors),
    };
    if (errors.length > 0) fail(errors);
    res.json(setOnboardingFlags(db, Number(req.params.id), patch));
  });

  // ── Self-service: one's own record (server/profile.ts) ───────────────
  // No id in these paths: they act on the signed-in person's own record and
  // nobody else's, whatever the level (server/access.ts lets `view` in).
  app.get('/api/me/profile', (_req, res) => {
    res.json(ownProfile(db, requireOwn(db, actorOf(res, auth))));
  });

  app.put('/api/me/profile', (req, res) => {
    const actor = actorOf(res, auth);
    const own = requireOwn(db, actor);
    const changed = updateOwnProfile(db, own, body(req), actor);
    // Which fields, never their values: private data stays out of the audit trail.
    if (changed.length > 0) void platform.audit({ actor, action: 'employee.profile_updated', resource: `employee:${own}`, metadata: { fields: changed, via: 'self' } });
    res.json(ownProfile(db, own));
  });

  app.post('/api/me/profile/requests', (req, res) => {
    const actor = actorOf(res, auth);
    const own = requireOwn(db, actor);
    const created = requestChange(db, own, body(req), actor);
    void platform.audit({ actor, action: 'employee.change_requested', resource: `employee:${own}`, metadata: { field: created.field, request: created.id } });
    res.status(201).json(created);
  });

  app.post('/api/me/profile/requests/:id/withdraw', (req, res) => {
    const actor = actorOf(res, auth);
    res.json(withdrawRequest(db, Number(req.params.id), requireOwn(db, actor), actor));
  });

  // ── HR's side of self-service ────────────────────────────────────────
  app.get('/api/profile-requests', (req, res) => {
    const status = typeof req.query.status === 'string' && ['pending', 'approved', 'rejected', 'withdrawn'].includes(req.query.status) ? (req.query.status as 'pending') : undefined;
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listRequests(db, { status }, page), ...page });
  });

  const decide = (decision: 'approved' | 'rejected') => (req: Request, res: Response) => {
    const actor = actorOf(res, auth);
    const note = typeof body(req).note === 'string' && (body(req).note as string).trim() !== '' ? (body(req).note as string).trim().slice(0, 300) : null;
    const decided = decideRequest(db, Number(req.params.id), decision, note, actor, accessOf(res));
    void platform.audit({ actor, action: `employee.change_${decision}`, resource: `employee:${decided.employee_id}`, metadata: { field: decided.field, request: decided.id } });
    res.json(decided);
  };
  app.post('/api/profile-requests/:id/approve', decide('approved'));
  app.post('/api/profile-requests/:id/reject', decide('rejected'));

  app.get('/api/employees/:id/private', (req, res) => {
    const id = Number(req.params.id);
    res.json({ private: privateOf(db, id), changes: changesOf(db, id) });
  });

  app.put('/api/employees/:id/private', (req, res) => {
    const actor = actorOf(res, auth);
    const id = Number(req.params.id);
    const changed = updatePrivateByHr(db, id, body(req), actor);
    if (changed.length > 0) void platform.audit({ actor, action: 'employee.profile_updated', resource: `employee:${id}`, metadata: { fields: changed, via: 'hr' } });
    res.json({ private: privateOf(db, id), changes: changesOf(db, id) });
  });

  app.delete('/api/employees/:id/private', (req, res) => {
    const actor = actorOf(res, auth);
    const id = Number(req.params.id);
    erasePrivate(db, id, actor);
    void platform.audit({ actor, action: 'employee.private_data_erased', resource: `employee:${id}` });
    res.json({ private: privateOf(db, id), changes: changesOf(db, id) });
  });

  // ── Org chart & onboarding views ─────────────────────────────────────
  app.get('/api/orgchart', (_req, res) => {
    res.json({ roots: orgChart(db) });
  });

  app.get('/api/onboarding', (_req, res) => {
    res.json(onboardingLists(db));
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
