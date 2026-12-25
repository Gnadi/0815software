import express, { type NextFunction, type Request, type Response } from 'express';
import { pageOr422 } from './paging.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { day, inReadersLanguage, t } from './language.js';
import { isCalendarDay, requestError } from './request-errors.js';
import type Database from 'better-sqlite3';
import { weekStartOf } from '../shared/time.js';
import type { FieldError } from '../shared/types.js';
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
import { lastDayFromDirectory } from './directory-peer.js';
import { createHandoff, isRedeemPath, requestedAccess, signOutResponse } from './handoff.js';
import { parseSummaryContext } from '../shared/summary.js';
import { moduleSummary } from './summary.js';
import { exportRange } from './csv.js';
import { importTransfer } from './transfer-import.js';
import { noopPlatform, OfferFetchError, type PlatformHooks } from './platform.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import { EXPORT_PROFILES, getProfile } from './export-profiles.js';
import { assertMayRecordFor, assertMaySee, assertNotSelf, employeeOf } from './ownership.js';
import { discardTimer, readTimerSettings, runningTimer, runningTimers, startTimer, stopTimer, timerSettingsStamp, updateTimer, validateTimerSettings, writeTimerSettings, type TimerInput } from './timer.js';
import { dueReminders, listReminders, runReminders } from './reminders.js';
import { myOverview } from './my-area.js';
import {
  addRate,
  claimDetail,
  claimHandedOver,
  claimPaidByInvoicing,
  claimPaymentReturned,
  claimsToHandOver,
  claimTransfer,
  createMileage,
  createReceipt,
  createTrip,
  decideClaim,
  deleteMileage,
  deleteReceipt,
  deleteReceiptFile,
  deleteTrip,
  expenseSettingsStamp,
  getBankAccount,
  getMileage,
  getReceipt,
  getReceiptFile,
  getTrip,
  listClaims,
  listMileage,
  listRates,
  listReceipts,
  listTrips,
  markClaimPaid,
  MAX_RECEIPT_FILE_BYTES,
  payrollCsv,
  putReceiptFile,
  ratesInForce,
  readExpenseSettings,
  setBankAccount,
  subjectOf,
  submitClaim,
  updateMileage,
  updateReceipt,
  updateTrip,
  validateExpenseSettings,
  withdrawClaim,
  writeExpenseSettings,
  clientId,
} from './expenses.js';
import type { Employee } from '../shared/types.js';
import { fmtEuro, letter, sendExpenseMail, tellEmployee } from './expense-platform.js';
import { claimTitle } from '../shared/claim-title.js';
import { msg } from '../shared/i18n.js';
import { CLAIM_STATUSES, type ClaimStatus } from '../shared/expense-types.js';
import { maskIban } from '../shared/iban.js';
import { localDateOf } from '../shared/expenses.js';
import {
  certifyRequest,
  correctRequest,
  addEntitlement,
  balance,
  calendar,
  createRequest,
  decideRequest,
  getRequest,
  holidaysOf,
  leaveSettingsStamp,
  listEntitlements,
  listRequestsPage,
  readLeaveSettings,
  requestEvents,
  validateLeaveSettings,
  withdrawRequest,
  writeLeaveSettings,
  type Viewer,
} from './leave.js';
import { FLEX_KINDS, LEAVE_STATUSES, LEAVE_TYPES, TASK_STATUSES, type FlexKind, type LeaveStatus, type LeaveType, type TaskStatus } from '../shared/types.js';
import { addSchedule, listSchedules, removeSchedule, scheduleCorrections } from './schedules.js';
import { board, createMilestone, deleteMilestone, getBoardTask, moveTask, planTask, portfolio, taskEvents, tasksOf, updateMilestone } from './planning.js';
import { addFlexEntry, flexAccount, flexDays, flexMonthCsv, flexOverview, listFlexEntries, monthEnd } from './flextime.js';
import {
  approveTimesheet,
  createEmployee,
  createEntry,
  entryOfClient,
  createProject,
  createTask,
  daySheet,
  deleteEmployee,
  deleteEntry,
  deleteProject,
  deleteTask,
  DomainError,
  getEmployee,
  getEntry,
  getProject,
  listEmployees,
  listProjects,
  listTimesheets,
  rangeSummary,
  rejectTimesheet,
  entryChanges,
  submitTimesheet,
  withdrawTimesheet,
  timesheetDetail,
  todayIso,
  updateEmployee,
  updateEntry,
  updateProject,
  updateTask,
  type EmployeeInput,
  type EntryInput,
  type ProjectInput,
} from './tracking.js';
import { eraseEmployee } from './erase.js';
import { inboxHandler } from './inbox.js';
import { collectInbox } from './inbox-rules.js';
import { MODULE_SLUG as INBOX_MODULE } from './access.js';
import { accessPolicy } from './access.js';
import { COOKIE_NAME } from './auth.js';
import { mountMcp } from './mcp.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function reqId(raw: unknown, field: string, errors: FieldError[]): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) errors.push({ field, message: `${field} must be a positive integer id` });
  return n;
}

function optText(raw: unknown, field: string, errors: FieldError[], maxLength = 200): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    errors.push({ field, message: `${field} must be a string` });
    return null;
  }
  if (raw.length > maxLength) errors.push({ field, message: `${field} must be at most ${maxLength} characters` });
  return raw;
}

function reqDate(raw: unknown, field: string, errors: FieldError[]): string {
  if (!isCalendarDay(raw)) {
    errors.push({ field, message: `${field} must be a date in YYYY-MM-DD format` });
    return '';
  }
  return raw;
}

function optBool(raw: unknown, field: string, errors: FieldError[]): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  errors.push({ field, message: `${field} must be a boolean` });
  return null;
}

function reqCents(raw: unknown, field: string, errors: FieldError[]): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 100_000_000) {
    errors.push({ field, message: `${field} must be a non-negative integer amount in cents` });
    return 0;
  }
  return n;
}

function validateProject(input: Record<string, unknown>): ProjectInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  const client = optText(input.client, 'client', errors, 160);
  const billableDefault = optBool(input.billable_default, 'billable_default', errors) ?? true;
  const rateCents = input.rate_cents === undefined || input.rate_cents === null ? undefined : reqCents(input.rate_cents, 'rate_cents', errors);
  // From when a changed rate holds; hours before that day keep theirs.
  const rateValidFrom = input.rate_valid_from === undefined || input.rate_valid_from === null || input.rate_valid_from === '' ? undefined : reqDate(input.rate_valid_from, 'rate_valid_from', errors);
  const active = optBool(input.active, 'active', errors) ?? true;
  // Budget in minutes; absent keeps it, null clears it.
  let budgetMinutes: number | null | undefined;
  if (input.budget_minutes === null || input.budget_minutes === '') budgetMinutes = null;
  else if (input.budget_minutes !== undefined) {
    const b = Number(input.budget_minutes);
    if (!Number.isInteger(b) || b <= 0 || b > 6_000_000) errors.push({ field: 'budget_minutes', message: 'budget_minutes is a positive whole number of minutes, or null' });
    else budgetMinutes = b;
  }
  if (errors.length > 0) fail(errors);
  return { name, client, billableDefault, rateCents, rateValidFrom, active, budgetMinutes };
}

function validateEmployee(input: Record<string, unknown>): EmployeeInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  const email = optText(input.email, 'email', errors, 160);
  if (email !== null && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
    errors.push({ field: 'email', message: 'Email must look like an email address' });
  }
  const leftOn = input.left_on === undefined ? undefined : input.left_on === null || input.left_on === '' ? null : reqDate(input.left_on, 'left_on', errors);
  if (errors.length > 0) fail(errors);
  return { name, email, leftOn };
}

function validateEntry(input: Record<string, unknown>): EntryInput {
  const errors: FieldError[] = [];
  const employeeId = reqId(input.employee_id, 'employee_id', errors);
  const projectId = reqId(input.project_id, 'project_id', errors);
  let taskId: number | null = null;
  if (input.task_id !== undefined && input.task_id !== null && input.task_id !== '') {
    taskId = reqId(input.task_id, 'task_id', errors);
  }
  const entryDate = reqDate(input.entry_date, 'entry_date', errors);

  // Minutes: integer, strictly positive, at most one full day (1440).
  const minutes = Number(input.minutes);
  if (
    typeof input.minutes === 'boolean' ||
    input.minutes === '' ||
    input.minutes === null ||
    input.minutes === undefined ||
    !Number.isInteger(minutes) ||
    minutes <= 0 ||
    minutes > 1440
  ) {
    errors.push({ field: 'minutes', message: 'Minutes must be a whole number between 1 and 1440' });
  }
  const billable = optBool(input.billable, 'billable', errors);
  const note = optText(input.note, 'note', errors, 500);
  const cid = clientId(input, errors);
  if (errors.length > 0) fail(errors);
  return { employeeId, projectId, taskId, entryDate, minutes, billable, note, clientId: cid };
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
  // What waits for one person here — for a shell's badge and "Waiting for
  // you" page (server/inbox.ts, shared/summary.ts). The stack token only.
  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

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

  // ── Expense claims for the invoicing module (server/expenses.ts) ─────
  // It takes approved claims over as bills to pay by bank transfer, and says
  // when it has and when they are paid (shared/expense-transfer.ts).
  app.get('/api/transfer/expense-claims', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json({ claims: claimsToHandOver(db) });
  });

  app.get('/api/transfer/expense-claims/:number', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json(claimTransfer(db, req.params.number));
  });

  app.post('/api/transfer/expense-claims/:number/handed-over', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json(claimHandedOver(db, req.params.number, body(req)));
  });

  app.post('/api/transfer/expense-claims/:number/paid', async (req, res) => {
    requireServiceToken(req, 'transfer');
    const result = claimPaidByInvoicing(db, req.params.number, body(req));
    const claim = db.prepare('SELECT id FROM expense_claims WHERE number = ?').get(req.params.number) as { id: number };
    await tellEmployee(db, platform, claim.id, 'paid');
    res.json(result);
  });

  app.post('/api/transfer/expense-claims/:number/payment-returned', async (req, res) => {
    requireServiceToken(req, 'transfer');
    const result = claimPaymentReturned(db, req.params.number, body(req));
    if (result.returned) {
      const claim = db.prepare('SELECT id FROM expense_claims WHERE number = ?').get(req.params.number) as { id: number };
      await tellEmployee(db, platform, claim.id, 'returned');
    }
    res.json(result);
  });

  // ── The last working day, from the directory (server/directory-peer.ts) ─
  // A scope of its own: whoever hands expense claims over ends nobody's
  // employment, and the directory reads no claims.
  app.put('/api/directory/last-day', (req, res) => {
    requireServiceToken(req, 'employment');
    const { status, body: answer, event } = lastDayFromDirectory(db, body(req));
    if (event) void platform.audit(event);
    res.status(status).json(answer);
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

  app.post('/api/logout', (_req, res) => {
    endSession(sessions, res);
    res.json({ ok: true });
  });

  app.get('/api/me', (_req, res) => {
    const actor = actorOf(res, auth);
    // Which employee this identity is, so the screens open on the person's own
    // sheet — and, below `manage`, offer no other (server/ownership.ts).
    res.json({ username: actor, access: accessOf(res), employee_id: employeeOf(db, actor) });
  });

  // ── Projects & tasks ─────────────────────────────────────────────────
  app.get('/api/projects', (req, res) => {
    const active = req.query.active === '1' || req.query.active === 'true';
    res.json({ projects: listProjects(db, !active) });
  });

  app.post('/api/projects', (req, res) => {
    const id = createProject(db, validateProject(body(req)));
    res.status(201).json(getProject(db, id));
  });

  // ── Plan an accepted offer as a project ──────────────────────────────
  // The step between selling work and doing it. It fetches the offer as a
  // neutral document transfer (shared/transfer.ts) — the same one MOD-04 bills
  // — and creates a project with one task per line, so hours land against the
  // thing that was sold instead of a single undifferentiated bucket.
  //
  // The offer's money deliberately does NOT come across: a project's rate is
  // what an hour costs and an offer's total is what the job costs, and nothing
  // in the offer says how many hours are in it. See transfer-import.ts.
  //
  // Idempotent on the offer number: a retry returns the project the first call
  // produced, with 200 instead of 201, so one job's hours can never end up
  // split across two projects.
  app.post('/api/projects/import-offer', async (req, res) => {
    const reference = body(req).offer_number;
    if (typeof reference !== 'string' || reference.trim() === '') {
      fail([{ field: 'offer_number', message: 'offer_number is required' }]);
    }
    const offerNumber = reference.trim();

    let transfer: unknown;
    try {
      transfer = await platform.fetchOffer(offerNumber);
    } catch (err) {
      if (err instanceof OfferFetchError) throw new DomainError(err.status === 404 ? 404 : 502, err.message);
      throw err;
    }
    if (transfer === null) {
      throw new DomainError(501, 'No offer source is configured — set OFFERS_URL to plan offers from MOD-13');
    }

    const result = importTransfer(db, transfer);
    if (!result.replayed) {
      void platform.audit({
        actor: actorOf(res, auth),
        action: 'project.imported',
        resource: `project:${result.projectId}`,
        metadata: { origin: offerNumber, source: 'mod-13-offers' },
      });
    }
    res
      .status(result.replayed ? 200 : 201)
      .json({ ...getProject(db, result.projectId), imported: !result.replayed });
  });

  app.get('/api/projects/:id', (req, res) => {
    res.json(getProject(db, Number(req.params.id)));
  });

  app.put('/api/projects/:id', (req, res) => {
    updateProject(db, Number(req.params.id), validateProject(body(req)), actorOf(res, auth));
    res.json(getProject(db, Number(req.params.id)));
  });

  app.delete('/api/projects/:id', (req, res) => {
    deleteProject(db, Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/tasks', (req, res) => {
    const errors: FieldError[] = [];
    const name = typeof body(req).name === 'string' ? (body(req).name as string).trim() : '';
    if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Task name is required (max 160 characters)' });
    if (errors.length > 0) fail(errors);
    createTask(db, Number(req.params.id), name);
    res.status(201).json(getProject(db, Number(req.params.id)));
  });

  app.put('/api/tasks/:id', (req, res) => {
    const errors: FieldError[] = [];
    const name = typeof body(req).name === 'string' ? (body(req).name as string).trim() : '';
    if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Task name is required (max 160 characters)' });
    const active = optBool(body(req).active, 'active', errors) ?? true;
    if (errors.length > 0) fail(errors);
    updateTask(db, Number(req.params.id), name, active);
    res.json({ ok: true });
  });

  // ── Planning (server/planning.ts) ────────────────────────────────────
  const optDate = (raw: unknown, field: string, errors: FieldError[]): string | null =>
    raw === undefined || raw === null || raw === '' ? null : reqDate(raw, field, errors);
  const optRef = (raw: unknown, field: string, errors: FieldError[]): number | null =>
    raw === undefined || raw === null || raw === '' ? null : reqId(raw, field, errors);

  app.get('/api/portfolio', (req, res) => {
    res.json({ projects: portfolio(db, req.query.archived === '1') });
  });

  app.get('/api/projects/:id/board', (req, res) => {
    res.json(board(db, Number(req.params.id), viewerOf(res)));
  });

  app.get('/api/my-tasks', (req, res) => {
    const viewer = viewerOf(res);
    const own = employeeOf(db, viewer.actor);
    if (own === null) throw new DomainError(404, 'No employee record carries this login');
    res.json({ tasks: tasksOf(db, own, viewer, req.query.done === '1') });
  });

  app.get('/api/tasks/:id', (req, res) => {
    const id = Number(req.params.id);
    res.json({ task: getBoardTask(db, id, viewerOf(res)), events: taskEvents(db, id) });
  });

  app.put('/api/tasks/:id/plan', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const assigneeId = optRef(input.assignee_id, 'assignee_id', errors);
    const dueDate = optDate(input.due_date, 'due_date', errors);
    let estimateMinutes: number | null = null;
    if (input.estimate_minutes !== undefined && input.estimate_minutes !== null && input.estimate_minutes !== '') {
      const e = Number(input.estimate_minutes);
      if (!Number.isInteger(e) || e <= 0 || e > 600_000) errors.push({ field: 'estimate_minutes', message: 'estimate_minutes is a positive whole number of minutes, or null' });
      else estimateMinutes = e;
    }
    const milestoneId = optRef(input.milestone_id, 'milestone_id', errors);
    const description = optText(input.description, 'description', errors, 2000);
    if (errors.length > 0) fail(errors);
    const id = Number(req.params.id);
    planTask(db, id, { assigneeId, dueDate, estimateMinutes, milestoneId, description });
    const actor = actorOf(res, auth);
    void platform.audit({ actor, action: 'task.planned', resource: `task:${id}`, metadata: { assignee_id: assigneeId, due_date: dueDate, estimate_minutes: estimateMinutes } });
    res.json(getBoardTask(db, id, viewerOf(res)));
  });

  app.post('/api/tasks/:id/status', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const status = input.status as TaskStatus;
    if (!(TASK_STATUSES as readonly unknown[]).includes(status)) errors.push({ field: 'status', message: `status must be one of: ${TASK_STATUSES.join(', ')}` });
    const note = optText(input.note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    const viewer = viewerOf(res);
    const task = moveTask(db, Number(req.params.id), status, note, viewer);
    void platform.audit({ actor: viewer.actor, action: 'task.moved', resource: `task:${task.id}`, metadata: { status } });
    res.json(task);
  });

  const validateMilestone = (input: Record<string, unknown>) => {
    const errors: FieldError[] = [];
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
    const dueDate = reqDate(input.due_date, 'due_date', errors);
    if (errors.length > 0) fail(errors);
    return { name, dueDate };
  };

  app.post('/api/projects/:id/milestones', (req, res) => {
    const { name, dueDate } = validateMilestone(body(req));
    res.status(201).json(createMilestone(db, Number(req.params.id), name, dueDate));
  });

  app.put('/api/milestones/:id', (req, res) => {
    const { name, dueDate } = validateMilestone(body(req));
    res.json(updateMilestone(db, Number(req.params.id), name, dueDate));
  });

  app.delete('/api/milestones/:id', (req, res) => {
    deleteMilestone(db, Number(req.params.id));
    res.json({ ok: true });
  });

  app.delete('/api/tasks/:id', (req, res) => {
    deleteTask(db, Number(req.params.id));
    res.json({ ok: true });
  });

  // ── Employees ────────────────────────────────────────────────────────
  /** Everyone's name and work days — a colleague's contract hours and last day are theirs and the office's. */
  const shownEmployee = (res: Response) => {
    const { actor, access } = viewerOf(res);
    const own = employeeOf(db, actor);
    return (e: Employee): Employee => (access === 'manage' || e.id === own ? e : { ...e, weekly_minutes: null, left_on: null });
  };
  /** Before any row of one person's hours is read (server/ownership.ts). */
  const mayRead = (res: Response, employeeId: number): number => {
    getEmployee(db, employeeId);
    assertMaySee(db, actorOf(res, auth), accessOf(res), employeeId);
    return employeeId;
  };

  app.get('/api/employees', (_req, res) => {
    res.json({ employees: listEmployees(db).map(shownEmployee(res)) });
  });

  app.post('/api/employees', (req, res) => {
    const id = createEmployee(db, validateEmployee(body(req)));
    res.status(201).json(getEmployee(db, id));
  });

  app.get('/api/employees/:id', (req, res) => {
    res.json(shownEmployee(res)(getEmployee(db, Number(req.params.id))));
  });

  app.put('/api/employees/:id', (req, res) => {
    updateEmployee(db, Number(req.params.id), validateEmployee(body(req)), actorOf(res, auth));
    res.json(getEmployee(db, Number(req.params.id)));
  });

  app.delete('/api/employees/:id', (req, res) => {
    deleteEmployee(db, Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/employees/:id/erase', (req, res) => {
    const id = Number(req.params.id);
    const actor = actorOf(res, auth);
    eraseEmployee(db, id, { today: todayIso(), country: readLeaveSettings(db).country });
    void platform.audit({ actor, action: 'employee.erased', resource: `employee:${id}` });
    res.json(getEmployee(db, id));
  });

  // ── Absences (server/leave.ts) ───────────────────────────────────────
  // The policy says who may write at all; leave.ts says whose leave
  // (mayActFor) and who decides (mayDecide) — never one's own.
  const viewerOf = (res: Response): Viewer => ({ actor: actorOf(res, auth), access: accessOf(res) });
  const optInt = (raw: unknown): number | undefined => (raw === undefined || raw === '' ? undefined : Number(raw));

  app.get('/api/leave/requests', (req, res) => {
    const status = typeof req.query.status === 'string' && (LEAVE_STATUSES as readonly string[]).includes(req.query.status) ? (req.query.status as LeaveStatus) : undefined;
    const page = pageOr422(req, res);
    if (!page) return;
    const filter = { employeeId: optInt(req.query.employee_id), year: optInt(req.query.year), status, toDecide: req.query.to_decide === '1' };
    res.json({ ...listRequestsPage(db, viewerOf(res), filter, page), ...page });
  });

  app.post('/api/leave/requests', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const viewer = viewerOf(res);
    // Without an employee_id it is one's own leave.
    const employeeId =
      input.employee_id === undefined || input.employee_id === null || input.employee_id === ''
        ? (employeeOf(db, viewer.actor) ?? 0)
        : reqId(input.employee_id, 'employee_id', errors);
    if (employeeId === 0) throw new DomainError(403, `No employee record carries ${viewer.actor} — ask a manager to add your email to it`);
    const type = input.type as LeaveType;
    if (!(LEAVE_TYPES as readonly unknown[]).includes(type)) errors.push({ field: 'type', message: `type must be one of: ${LEAVE_TYPES.join(', ')}` });
    const startDate = reqDate(input.start_date, 'start_date', errors);
    const endDate = input.end_date === undefined || input.end_date === '' ? startDate : reqDate(input.end_date, 'end_date', errors);
    if (input.half_day !== undefined && typeof input.half_day !== 'boolean') errors.push({ field: 'half_day', message: 'half_day is true or false' });
    const note = optText(input.note, 'note', errors, 300);
    // Whatever is written there would be a diagnosis, and nobody needs one to plan a day.
    if (type === 'sick' && note) errors.push({ field: 'note', message: 'Sick leave carries no note — the reason is nobody else’s business' });
    if (errors.length > 0) fail(errors);
    const request = createRequest(db, { employeeId, type, startDate, endDate, halfDay: input.half_day === true, note }, viewer);
    // One word for every kind: a name of its own for sick leave would write
    // health data into the audit log, which has no end to its keeping.
    void platform.audit({ actor: viewer.actor, action: 'leave.entered', resource: `employee:${employeeId}`, metadata: { request: request.id } });
    res.status(201).json(request);
  });

  app.get('/api/leave/requests/:id', (req, res) => {
    const id = Number(req.params.id);
    res.json({ request: getRequest(db, id, viewerOf(res)), events: requestEvents(db, id, viewerOf(res)) });
  });

  const decide = (decision: 'approved' | 'rejected') => (req: Request, res: Response) => {
    const errors: FieldError[] = [];
    const note = optText(body(req).note, 'note', errors, 300);
    if (decision === 'rejected' && !note) errors.push({ field: 'note', message: 'A rejection says why' });
    if (errors.length > 0) fail(errors);
    const viewer = viewerOf(res);
    const request = decideRequest(db, Number(req.params.id), decision, note, viewer);
    void platform.audit({ actor: viewer.actor, action: `leave.${decision}`, resource: `employee:${request.employee_id}`, metadata: { request: request.id } });
    res.json(request);
  };
  app.post('/api/leave/requests/:id/approve', decide('approved'));
  app.post('/api/leave/requests/:id/reject', decide('rejected'));

  app.post('/api/leave/requests/:id/withdraw', (req, res) => {
    const viewer = viewerOf(res);
    const request = withdrawRequest(db, Number(req.params.id), viewer);
    void platform.audit({ actor: viewer.actor, action: 'leave.withdrawn', resource: `employee:${request.employee_id}`, metadata: { request: request.id } });
    res.json(request);
  });

  // An absence that did not go as entered: a new last day, or none at all.
  app.post('/api/leave/requests/:id/correct', (req, res) => {
    const errors: FieldError[] = [];
    const input = body(req);
    const cancel = input.cancel === true;
    const endDate = cancel ? null : reqDate(input.end_date, 'end_date', errors);
    const note = optText(input.note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    const viewer = viewerOf(res);
    const request = correctRequest(db, Number(req.params.id), endDate, note, viewer);
    void platform.audit({ actor: viewer.actor, action: 'leave.corrected', resource: `employee:${request.employee_id}`, metadata: { request: request.id } });
    res.json(request);
  });

  // The word "certificate" stays out of the audit log, for the reason above.
  app.post('/api/leave/requests/:id/certificate', (req, res) => {
    const viewer = viewerOf(res);
    const request = certifyRequest(db, Number(req.params.id), viewer);
    void platform.audit({ actor: viewer.actor, action: 'leave.corrected', resource: `employee:${request.employee_id}`, metadata: { request: request.id } });
    res.json(request);
  });

  app.get('/api/leave/balance', (req, res) => {
    const viewer = viewerOf(res);
    const employeeId = optInt(req.query.employee_id) ?? employeeOf(db, viewer.actor);
    if (employeeId === null || employeeId === undefined) throw new DomainError(404, 'No employee record carries this login');
    res.json(balance(db, mayRead(res, employeeId), optInt(req.query.year) ?? Number(todayIso().slice(0, 4))));
  });

  app.get('/api/employees/:id/entitlements', (req, res) => {
    res.json({ entitlements: listEntitlements(db, mayRead(res, Number(req.params.id)), optInt(req.query.year)) });
  });

  app.post('/api/employees/:id/entitlements', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const year = Number(input.year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) errors.push({ field: 'year', message: 'year is a four-digit year' });
    const kind = input.kind ?? 'allowance';
    if (kind !== 'allowance' && kind !== 'carryover' && kind !== 'adjustment') errors.push({ field: 'kind', message: 'kind is allowance, carryover or adjustment' });
    const days = Number(input.days);
    // Half days count; a correction may be negative, an allowance may not.
    if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 366 || Math.round(days * 2) !== days * 2 || (kind !== 'adjustment' && days < 0)) {
      errors.push({ field: 'days', message: 'days is a non-zero number of whole or half days (negative only as an adjustment)' });
    }
    const note = optText(input.note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    assertNotSelf(db, actor, Number(req.params.id), msg('Nobody books their own leave days — somebody else with manage access has to'));
    const entry = addEntitlement(db, Number(req.params.id), { year, kind: kind as 'allowance', days, note }, actor);
    void platform.audit({ actor, action: 'leave.entitlement', resource: `employee:${req.params.id}`, metadata: { year, kind, days } });
    res.status(201).json(entry);
  });

  app.get('/api/leave/calendar', (req, res) => {
    const month = typeof req.query.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month) ? req.query.month : todayIso().slice(0, 7);
    res.json({ month, ...calendar(db, month, viewerOf(res)) });
  });

  app.get('/api/leave/holidays', (req, res) => {
    const year = optInt(req.query.year) ?? Number(todayIso().slice(0, 4));
    if (!Number.isInteger(year) || year < 1900 || year > 9999) fail([{ field: 'year', message: 'year must be YYYY' }]);
    res.json({ year, holidays: [...holidaysOf(db, year)].map(([date, name]) => ({ date, name })).sort((a, b) => a.date.localeCompare(b.date)) });
  });

  app.get('/api/leave/settings', (_req, res) => {
    res.json({ settings: readLeaveSettings(db), ...leaveSettingsStamp(db) });
  });

  app.put('/api/leave/settings', (req, res) => {
    const settings = validateLeaveSettings(body(req));
    const actor = actorOf(res, auth);
    writeLeaveSettings(db, settings, actor);
    void platform.audit({ actor, action: 'leave.settings', resource: 'leave-settings' });
    res.json({ settings, ...leaveSettingsStamp(db) });
  });

  // ── Working time and flexitime (server/schedules.ts, server/flextime.ts) ──
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

  app.get('/api/employees/:id/schedules', (req, res) => {
    const id = mayRead(res, Number(req.params.id));
    res.json({ schedules: listSchedules(db, id), corrections: scheduleCorrections(db, id) });
  });

  app.post('/api/employees/:id/schedules', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const validFrom = reqDate(input.valid_from, 'valid_from', errors);
    // Weekly hours as whole minutes (38.5 h = 2310); null: no flexitime account.
    let weeklyMinutes: number | null = null;
    if (input.weekly_minutes !== null && input.weekly_minutes !== undefined && input.weekly_minutes !== '') {
      const w = Number(input.weekly_minutes);
      if (!Number.isInteger(w) || w <= 0 || w > 4200) errors.push({ field: 'weekly_minutes', message: 'weekly_minutes is whole minutes, 1 to 4200 (70 h), or null' });
      else weeklyMinutes = w;
    }
    const raw = String(input.work_days ?? '');
    if (!/^[1-7]{1,7}$/.test(raw) || new Set(raw).size !== raw.length) {
      errors.push({ field: 'work_days', message: 'Work days are weekday digits 1 (Mon) to 7 (Sun), each once, e.g. 12345' });
    }
    const note = optText(input.note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    assertNotSelf(db, actor, Number(req.params.id), msg('Nobody sets their own contract hours — somebody else with manage access has to'));
    const schedule = addSchedule(db, Number(req.params.id), { validFrom, weeklyMinutes, workDays: [...raw].sort().join(''), note, correct: input.correct === true }, actor);
    void platform.audit({ actor, action: 'worktime.schedule', resource: `employee:${req.params.id}`, metadata: { valid_from: validFrom, weekly_minutes: weeklyMinutes, corrected: input.correct === true } });
    res.status(201).json(schedule);
  });

  // Entered from the wrong date: taken away again, the row itself stays.
  app.post('/api/employees/:id/schedules/remove', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const validFrom = reqDate(input.valid_from, 'valid_from', errors);
    const note = optText(input.note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    const id = Number(req.params.id);
    assertNotSelf(db, actor, id, msg('Nobody sets their own contract hours — somebody else with manage access has to'));
    removeSchedule(db, id, validFrom, note, actor);
    void platform.audit({ actor, action: 'worktime.schedule_removed', resource: `employee:${id}`, metadata: { valid_from: validFrom } });
    res.json({ schedules: listSchedules(db, id), corrections: scheduleCorrections(db, id) });
  });

  /** Whose account: the query's employee, or the signed-in person's own. */
  const accountHolder = (req: Request, res: Response): number => {
    const id = optInt(req.query.employee_id) ?? employeeOf(db, viewerOf(res).actor);
    if (id === null || id === undefined) throw new DomainError(404, 'No employee record carries this login');
    return mayRead(res, id);
  };

  app.get('/api/flex/account', (req, res) => {
    const errors: FieldError[] = [];
    const asOf = req.query.as_of === undefined ? todayIso() : reqDate(req.query.as_of, 'as_of', errors);
    if (errors.length > 0) fail(errors);
    res.json(flexAccount(db, accountHolder(req, res), asOf, viewerOf(res)));
  });

  app.get('/api/flex/days', (req, res) => {
    const month = typeof req.query.month === 'string' && MONTH_RE.test(req.query.month) ? req.query.month : todayIso().slice(0, 7);
    res.json({ month, days: flexDays(db, accountHolder(req, res), `${month}-01`, monthEnd(month), viewerOf(res)) });
  });

  app.get('/api/flex/overview', (_req, res) => {
    res.json({ as_of: todayIso(), rows: flexOverview(db, todayIso()) });
  });

  app.get('/api/employees/:id/flex-entries', (req, res) => {
    res.json({ entries: listFlexEntries(db, mayRead(res, Number(req.params.id))) });
  });

  app.post('/api/employees/:id/flex-entries', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const kind = input.kind as FlexKind;
    if (!(FLEX_KINDS as readonly unknown[]).includes(kind)) errors.push({ field: 'kind', message: `kind must be one of: ${FLEX_KINDS.join(', ')}` });
    const minutes = Number(input.minutes);
    // A payout is the minutes paid, so positive; a correction may go either way.
    if (!Number.isInteger(minutes) || minutes === 0 || Math.abs(minutes) > 100_000 || (kind === 'payout' && minutes < 0)) {
      errors.push({ field: 'minutes', message: 'minutes is a non-zero whole number (positive for a payout)' });
    }
    const effectiveDate = input.effective_date === undefined ? todayIso() : reqDate(input.effective_date, 'effective_date', errors);
    const note = optText(input.note, 'note', errors, 300);
    if (kind === 'adjustment' && !note) errors.push({ field: 'note', message: 'A correction says why' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    assertNotSelf(db, actor, Number(req.params.id), msg('Nobody books their own flexitime — somebody else with manage access has to'));
    const entry = addFlexEntry(db, Number(req.params.id), { kind, minutes, effectiveDate, note }, actor);
    void platform.audit({ actor, action: `worktime.${kind}`, resource: `employee:${req.params.id}`, metadata: { minutes: entry.minutes, effective_date: effectiveDate } });
    res.status(201).json(entry);
  });

  app.get('/api/export/flex.csv', (req, res) => {
    if (typeof req.query.month !== 'string' || !MONTH_RE.test(req.query.month)) fail([{ field: 'month', message: 'month must be YYYY-MM' }]);
    const month = req.query.month as string;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="flexitime-${month}.csv"`);
    res.send(flexMonthCsv(db, month, viewerOf(res)));
  });

  // ── Time entries & daily grid ─────────────────────────────────────────
  app.get('/api/day', (req, res) => {
    const errors: FieldError[] = [];
    const employeeId = reqId(req.query.employee_id, 'employee_id', errors);
    const date = reqDate(req.query.date ?? todayIso(), 'date', errors);
    if (errors.length > 0) fail(errors);
    res.json(daySheet(db, mayRead(res, employeeId), date));
  });

  app.post('/api/entries', (req, res) => {
    const input = validateEntry(body(req));
    assertMayRecordFor(db, actorOf(res, auth), accessOf(res), input.employeeId);
    const booked = input.clientId ? entryOfClient(db, input.employeeId, input.clientId) : null;
    if (booked !== null) {
      res.json(getEntry(db, booked));
      return;
    }
    const id = createEntry(db, input, actorOf(res, auth));
    res.status(201).json(getEntry(db, id));
  });

  app.get('/api/entries/:id', (req, res) => {
    const entry = getEntry(db, Number(req.params.id));
    mayRead(res, entry.employee_id);
    res.json(entry);
  });

  app.get('/api/entries/:id/changes', (req, res) => {
    const changes = entryChanges(db, Number(req.params.id));
    if (changes.length === 0) throw new DomainError(404, 'No changes are recorded for this entry');
    // Moved from one person to another, it is a manager's to read: each would see the other's hours.
    for (const person of new Set(changes.map((c) => c.employee_id))) mayRead(res, person);
    res.json({ changes });
  });

  app.put('/api/entries/:id', (req, res) => {
    const input = validateEntry(body(req));
    // Both the person the entry is for now and the one it would move to.
    assertMayRecordFor(db, actorOf(res, auth), accessOf(res), getEntry(db, Number(req.params.id)).employee_id);
    assertMayRecordFor(db, actorOf(res, auth), accessOf(res), input.employeeId);
    updateEntry(db, Number(req.params.id), input, actorOf(res, auth));
    res.json(getEntry(db, Number(req.params.id)));
  });

  app.delete('/api/entries/:id', (req, res) => {
    assertMayRecordFor(db, actorOf(res, auth), accessOf(res), getEntry(db, Number(req.params.id)).employee_id);
    deleteEntry(db, Number(req.params.id), actorOf(res, auth));
    res.json({ ok: true });
  });

  // ── The timer (server/timer.ts) ──────────────────────────────────────
  // Whose timer: the one named, else the signed-in person's own. Held to the
  // same rule as an entry (server/ownership.ts) — below `manage`, only one's own.
  const timerHolder = (raw: unknown, res: Response, write: boolean): number => {
    if (raw !== undefined && raw !== null && raw !== '') {
      const errors: FieldError[] = [];
      const id = reqId(raw, 'employee_id', errors);
      if (errors.length > 0) fail(errors);
      if (write) assertMayRecordFor(db, actorOf(res, auth), accessOf(res), id);
      else mayRead(res, id);
      return id;
    }
    const own = employeeOf(db, actorOf(res, auth));
    if (own === null) throw new DomainError(404, 'No employee record carries this login — name the employee');
    if (write) assertMayRecordFor(db, actorOf(res, auth), accessOf(res), own);
    return own;
  };
  const validateTimer = (input: Record<string, unknown>, employeeId: number): TimerInput => {
    const errors: FieldError[] = [];
    const projectId = reqId(input.project_id, 'project_id', errors);
    const taskId = input.task_id === undefined || input.task_id === null || input.task_id === '' ? null : reqId(input.task_id, 'task_id', errors);
    const billable = optBool(input.billable, 'billable', errors);
    const note = optText(input.note, 'note', errors, 500);
    if (errors.length > 0) fail(errors);
    return { employeeId, projectId, taskId, note, billable };
  };

  app.get('/api/timer', (req, res) => {
    res.json({ timer: runningTimer(db, timerHolder(req.query.employee_id, res, false)) });
  });

  // Who is on the clock right now — the office's view (server/access.ts).
  app.get('/api/timers', (_req, res) => {
    res.json({ timers: runningTimers(db) });
  });

  app.post('/api/timer/start', (req, res) => {
    const input = validateTimer(body(req), timerHolder(body(req).employee_id, res, true));
    res.status(201).json(startTimer(db, input, actorOf(res, auth)));
  });

  app.put('/api/timer', (req, res) => {
    res.json({ timer: updateTimer(db, validateTimer(body(req), timerHolder(body(req).employee_id, res, true))) });
  });

  app.post('/api/timer/stop', (req, res) => {
    const b = body(req);
    const employeeId = timerHolder(b.employee_id, res, true);
    let stoppedAt: number | undefined;
    if (b.stopped_at !== undefined && b.stopped_at !== null && b.stopped_at !== '') {
      stoppedAt = typeof b.stopped_at === 'string' ? Date.parse(b.stopped_at) : NaN;
      if (Number.isNaN(stoppedAt)) fail([{ field: 'stopped_at', message: 'stopped_at is an ISO date-time' }]);
    }
    res.json(stopTimer(db, employeeId, actorOf(res, auth), Date.now(), stoppedAt));
  });

  app.post('/api/timer/discard', (req, res) => {
    discardTimer(db, timerHolder(body(req).employee_id, res, true), actorOf(res, auth));
    res.json({ ok: true });
  });

  // ── Timer & reminder settings, reminders (server/reminders.ts) ────────
  const timerSettingsResponse = () => ({ settings: readTimerSettings(db), ...timerSettingsStamp(db), notification_configured: Boolean(platform.notificationConfigured) });

  app.get('/api/settings/timer', (_req, res) => {
    res.json(timerSettingsResponse());
  });

  app.put('/api/settings/timer', (req, res) => {
    writeTimerSettings(db, validateTimerSettings(body(req)), actorOf(res, auth));
    res.json(timerSettingsResponse());
  });

  app.get('/api/reminders', (_req, res) => {
    res.json({ sent: listReminders(db), due: dueReminders(db).map(({ body: _b, ...r }) => r), notification_configured: Boolean(platform.notificationConfigured) });
  });

  // Send what is due now, without waiting for the tick.
  app.post('/api/reminders/run', async (_req, res) => {
    if (!platform.notificationConfigured) throw new DomainError(501, 'No notification hub is configured — set NOTIFICATION_URL to send reminders');
    res.json({ sent: await runReminders(db, platform) });
  });

  // ── My area (server/my-area.ts) ──────────────────────────────────────
  app.get('/api/my-overview', (_req, res) => {
    const viewer = viewerOf(res);
    const own = employeeOf(db, viewer.actor);
    if (own === null) throw new DomainError(404, 'No employee record carries this login — ask a manager to add your email to one');
    res.json(myOverview(db, own, viewer));
  });

  // ── Weekly timesheets & approval ──────────────────────────────────────
  app.get('/api/timesheets', (req, res) => {
    const errors: FieldError[] = [];
    const employeeId = reqId(req.query.employee_id, 'employee_id', errors);
    if (errors.length > 0) fail(errors);
    res.json({ timesheets: listTimesheets(db, mayRead(res, employeeId)) });
  });

  app.get('/api/timesheets/:employeeId/:weekStart', (req, res) => {
    const errors: FieldError[] = [];
    const employeeId = reqId(req.params.employeeId, 'employee_id', errors);
    const weekStart = reqDate(req.params.weekStart, 'week_start', errors);
    if (errors.length > 0) fail(errors);
    // Normalise to the Monday so a mid-week date still resolves the week.
    res.json(timesheetDetail(db, mayRead(res, employeeId), weekStartOf(weekStart)));
  });

  function transitionHandler(
    fn: (
      db: Database.Database,
      employeeId: number,
      weekStart: string,
      actor: string,
      note: string | null,
    ) => unknown,
    withNote: boolean,
  ) {
    return (req: Request, res: Response) => {
      const errors: FieldError[] = [];
      const employeeId = reqId(body(req).employee_id, 'employee_id', errors);
      const weekStart = reqDate(body(req).week_start, 'week_start', errors);
      const note = withNote ? optText(body(req).note, 'note', errors, 300) : null;
      if (errors.length > 0) fail(errors);
      // As with leave and expense claims: a manager's own week is decided by
      // somebody else, or the approval vouches for nothing.
      assertNotSelf(db, actorOf(res, auth), employeeId, msg('Nobody decides their own timesheet — somebody else with manage access has to'));
      res.json(fn(db, employeeId, weekStartOf(weekStart), actorOf(res, auth), note));
    };
  }

  app.post('/api/timesheets/submit', (req, res) => {
    const errors: FieldError[] = [];
    const employeeId = reqId(body(req).employee_id, 'employee_id', errors);
    const weekStart = reqDate(body(req).week_start, 'week_start', errors);
    if (errors.length > 0) fail(errors);
    assertMayRecordFor(db, actorOf(res, auth), accessOf(res), employeeId);
    const submitted = submitTimesheet(db, employeeId, weekStartOf(weekStart), actorOf(res, auth));
    void platform.audit({ actor: actorOf(res, auth), action: 'timesheet.submitted', resource: `employee:${employeeId}`, metadata: { week_start: weekStartOf(weekStart) } });
    res.json(submitted);
  });
  app.post('/api/timesheets/withdraw', (req, res) => {
    const errors: FieldError[] = [];
    const employeeId = reqId(body(req).employee_id, 'employee_id', errors);
    const weekStart = reqDate(body(req).week_start, 'week_start', errors);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    assertMayRecordFor(db, actor, accessOf(res), employeeId);
    res.json(withdrawTimesheet(db, employeeId, weekStartOf(weekStart), actor));
  });
  app.post('/api/timesheets/approve', transitionHandler(approveTimesheet, true));
  app.post('/api/timesheets/reject', transitionHandler(rejectTimesheet, true));

  // ── Summaries (derived rollups) ───────────────────────────────────────
  app.get('/api/summary', (req, res) => {
    const errors: FieldError[] = [];
    const from = reqDate(req.query.from, 'from', errors);
    const to = reqDate(req.query.to, 'to', errors);
    if (errors.length > 0) fail(errors);
    if (from > to) fail([{ field: 'to', message: 'to must be on or after from' }]);
    res.json(rangeSummary(db, from, to));
  });

  // ── CSV export (payroll / billing) ────────────────────────────────────
  app.get('/api/export/profiles', (_req, res) => {
    res.json({
      profiles: EXPORT_PROFILES.map((p) => ({
        name: p.name,
        description: p.description,
        scope: p.scope,
        delimiter: p.delimiter,
        columns: p.columns.map((c) => ({ header: c.header })),
      })),
    });
  });

  app.get('/api/export/timesheets.csv', (req, res) => {
    const errors: FieldError[] = [];
    const name = typeof req.query.profile === 'string' ? req.query.profile : '';
    const profile = getProfile(name);
    if (!profile) {
      errors.push({
        field: 'profile',
        message: `profile must be one of: ${EXPORT_PROFILES.map((p) => p.name).join(', ')}`,
      });
    }
    const from = reqDate(req.query.from, 'from', errors);
    const to = reqDate(req.query.to, 'to', errors);
    if (errors.length > 0 || !profile) fail(errors);
    if (from > to) fail([{ field: 'to', message: 'to must be on or after from' }]);
    const csv = exportRange(db, profile, from, to);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="timesheet-${profile.name.toLowerCase()}-${from}_${to}.csv"`,
    );
    res.send(csv);
  });

  // ── Expenses (server/expenses.ts) ────────────────────────────────────
  // The policy says who may write at all; expenses.ts says whose items
  // (own, or manage), that a claimed item is locked, and that nobody decides
  // their own claim.
  const expenseAudit = (viewer: Viewer, action: string, resource: string, metadata?: Record<string, unknown>) =>
    void platform.audit({ actor: viewer.actor, action: `expense.${action}`, resource, metadata });
  const rawFile = express.raw({ type: () => true, limit: MAX_RECEIPT_FILE_BYTES });
  const itemFilter = (req: Request) => ({ employeeId: optInt(req.query.employee_id), open: req.query.open === '1' });

  // ── Settings and rates ──────────────────────────────────────────────
  app.get('/api/expenses/settings', (_req, res) => {
    res.json({ settings: readExpenseSettings(db), ...expenseSettingsStamp(db), notifications: Boolean(platform.notificationConfigured) });
  });

  app.put('/api/expenses/settings', (req, res) => {
    const settings = validateExpenseSettings(body(req));
    const viewer = viewerOf(res);
    writeExpenseSettings(db, settings, viewer.actor);
    expenseAudit(viewer, 'settings', 'expense-settings');
    res.json({ settings, ...expenseSettingsStamp(db), notifications: Boolean(platform.notificationConfigured) });
  });

  app.get('/api/expenses/rates', (req, res) => {
    res.json({
      rates: listRates(db, { kind: typeof req.query.kind === 'string' ? req.query.kind : undefined, country: typeof req.query.country === 'string' ? req.query.country : undefined }),
    });
  });

  app.get('/api/expenses/rates/in-force', (req, res) => {
    const date = isCalendarDay(req.query.date) ? req.query.date : localDateOf(Date.now(), readTimerSettings(db).timezone);
    res.json(ratesInForce(db, date));
  });

  app.post('/api/expenses/rates', (req, res) => {
    const viewer = viewerOf(res);
    const rate = addRate(db, body(req), viewer.actor);
    expenseAudit(viewer, 'rate', `expense-rate:${rate.kind}`, { country: rate.country, valid_from: rate.valid_from, amount_cents: rate.amount_cents });
    res.status(201).json(rate);
  });

  // ── Trips ───────────────────────────────────────────────────────────
  app.get('/api/expenses/trips', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listTrips(db, viewerOf(res), itemFilter(req), page), ...page });
  });
  app.post('/api/expenses/trips', (req, res) => {
    const viewer = viewerOf(res);
    const { trip, created } = createTrip(db, body(req), viewer);
    if (created) expenseAudit(viewer, 'trip.created', `employee:${trip.employee_id}`, { trip: trip.id });
    res.status(created ? 201 : 200).json(trip);
  });
  app.get('/api/expenses/trips/:id', (req, res) => {
    res.json(getTrip(db, Number(req.params.id), viewerOf(res)));
  });
  app.put('/api/expenses/trips/:id', (req, res) => {
    res.json(updateTrip(db, Number(req.params.id), body(req), viewerOf(res)));
  });
  app.delete('/api/expenses/trips/:id', (req, res) => {
    deleteTrip(db, Number(req.params.id), viewerOf(res));
    res.json({ ok: true });
  });

  // ── Mileage ─────────────────────────────────────────────────────────
  app.get('/api/expenses/mileage', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listMileage(db, viewerOf(res), itemFilter(req), page), ...page });
  });
  app.post('/api/expenses/mileage', (req, res) => {
    const viewer = viewerOf(res);
    const { mileage, created } = createMileage(db, body(req), viewer);
    if (created) expenseAudit(viewer, 'mileage.created', `employee:${mileage.employee_id}`, { mileage: mileage.id });
    res.status(created ? 201 : 200).json(mileage);
  });
  app.get('/api/expenses/mileage/:id', (req, res) => {
    res.json(getMileage(db, Number(req.params.id), viewerOf(res)));
  });
  app.put('/api/expenses/mileage/:id', (req, res) => {
    res.json(updateMileage(db, Number(req.params.id), body(req), viewerOf(res)));
  });
  app.delete('/api/expenses/mileage/:id', (req, res) => {
    deleteMileage(db, Number(req.params.id), viewerOf(res));
    res.json({ ok: true });
  });

  // ── Receipts ────────────────────────────────────────────────────────
  app.get('/api/expenses/receipts', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listReceipts(db, viewerOf(res), itemFilter(req), page), ...page });
  });
  app.post('/api/expenses/receipts', (req, res) => {
    const viewer = viewerOf(res);
    const { receipt, created } = createReceipt(db, body(req), viewer);
    if (created) expenseAudit(viewer, 'receipt.created', `employee:${receipt.employee_id}`, { receipt: receipt.id, source: receipt.source });
    res.status(created ? 201 : 200).json(receipt);
  });

  app.get('/api/expenses/receipts/:id', (req, res) => {
    res.json(getReceipt(db, Number(req.params.id), viewerOf(res)));
  });
  app.put('/api/expenses/receipts/:id', (req, res) => {
    res.json(updateReceipt(db, Number(req.params.id), body(req), viewerOf(res)));
  });
  app.delete('/api/expenses/receipts/:id', (req, res) => {
    deleteReceipt(db, Number(req.params.id), viewerOf(res));
    res.json({ ok: true });
  });
  app.put('/api/expenses/receipts/:id/file', rawFile, (req, res) => {
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.json(putReceiptFile(db, Number(req.params.id), data, viewerOf(res)));
  });
  app.get('/api/expenses/receipts/:id/file', (req, res) => {
    const file = getReceiptFile(db, Number(req.params.id), viewerOf(res));
    res.setHeader('Content-Type', file.content_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // A picture is shown; anything else is downloaded, never rendered here.
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', file.content_type.startsWith('image/') ? 'inline' : `attachment; filename="receipt-${req.params.id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('ETag', `"${file.sha256}"`);
    res.send(file.data);
  });
  app.delete('/api/expenses/receipts/:id/file', (req, res) => {
    res.json(deleteReceiptFile(db, Number(req.params.id), viewerOf(res)));
  });

  // ── Bank account ────────────────────────────────────────────────────
  app.get('/api/expenses/bank-account', (req, res) => {
    const viewer = viewerOf(res);
    res.json(getBankAccount(db, subjectOf(db, viewer, req.query.employee_id), viewer));
  });
  app.put('/api/expenses/bank-account', async (req, res) => {
    const viewer = viewerOf(res);
    const input = body(req);
    const employeeId = subjectOf(db, viewer, input.employee_id);
    const account = setBankAccount(db, employeeId, input, viewer);
    expenseAudit(viewer, 'bank_account.changed', `employee:${employeeId}`);
    // A changed payout account is how payroll fraud starts: the person hears
    // of every change, whoever made it.
    const person = db.prepare('SELECT name, email FROM employees WHERE id = ?').get(employeeId) as { name: string; email: string | null };
    if (person.email) {
      await sendExpenseMail(db,
        platform,
        person.email,
        t('The account your expenses are paid to has changed'),
        letter(person.name, t('from now on your expenses are paid to {iban} ({holder}), as entered by {person}. If this was not you or your office, tell them at once.', { iban: maskIban(account.iban), holder: account.holder, person: viewer.actor })),
        `mod-11:expense-bank:${employeeId}:${account.created_at}`,
      );
    }
    res.json({ account, history: getBankAccount(db, employeeId, viewer).history });
  });

  // ── Claims ──────────────────────────────────────────────────────────
  app.get('/api/expenses/claims', (req, res) => {
    const status = typeof req.query.status === 'string' && (CLAIM_STATUSES as readonly string[]).includes(req.query.status) ? (req.query.status as ClaimStatus) : undefined;
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listClaims(db, viewerOf(res), { employeeId: optInt(req.query.employee_id), status, toDecide: req.query.to_decide === '1' }, page), ...page });
  });

  app.post('/api/expenses/claims', async (req, res) => {
    const viewer = viewerOf(res);
    const { claim, created } = submitClaim(db, body(req), viewer);
    if (created) {
      expenseAudit(viewer, 'claim.submitted', `employee:${claim.claim.employee_id}`, { claim: claim.claim.number, total_cents: claim.claim.totals.total_cents });
      for (const to of readExpenseSettings(db).notify_on_submit) {
        await sendExpenseMail(db,
          platform,
          to,
          t('Expense claim {number} to decide', { number: claim.claim.number }),
          t('{name} submitted "{title}" ({amount}). Open MOD-11 → Expenses to decide it.', { name: claim.claim.employee_name, title: claimTitle(claim.claim.title, t, day), amount: fmtEuro(claim.claim.totals.total_cents) }),
          `mod-11:expense-claim:${claim.claim.number}:submitted:${to}`,
        );
      }
    }
    res.status(created ? 201 : 200).json(claim);
  });

  app.get('/api/expenses/claims/:id', (req, res) => {
    res.json(claimDetail(db, Number(req.params.id), viewerOf(res)));
  });

  const decideExpense = (decision: 'approved' | 'rejected') => async (req: Request, res: Response) => {
    const raw = body(req).note;
    const note = typeof raw === 'string' && raw.trim() !== '' ? raw.trim().slice(0, 300) : null;
    if (decision === 'rejected' && !note) throw new DomainError(422, 'Validation failed', [{ field: 'note', message: 'A returned claim says why' } satisfies FieldError]);
    const viewer = viewerOf(res);
    const detail = decideClaim(db, Number(req.params.id), decision, note, viewer);
    expenseAudit(viewer, `claim.${decision}`, `employee:${detail.claim.employee_id}`, { claim: detail.claim.number });
    await tellEmployee(db, platform, detail.claim.id, decision);
    res.json(detail);
  };
  app.post('/api/expenses/claims/:id/approve', decideExpense('approved'));
  app.post('/api/expenses/claims/:id/reject', decideExpense('rejected'));

  app.post('/api/expenses/claims/:id/withdraw', (req, res) => {
    const viewer = viewerOf(res);
    const detail = withdrawClaim(db, Number(req.params.id), viewer);
    expenseAudit(viewer, 'claim.withdrawn', `employee:${detail.claim.employee_id}`, { claim: detail.claim.number });
    res.json(detail);
  });

  app.post('/api/expenses/claims/:id/paid', async (req, res) => {
    const raw = body(req).reference;
    const reference = typeof raw === 'string' && raw.trim() !== '' ? raw.trim().slice(0, 80) : null;
    const viewer = viewerOf(res);
    const detail = markClaimPaid(db, Number(req.params.id), reference, viewer);
    expenseAudit(viewer, 'claim.paid', `employee:${detail.claim.employee_id}`, { claim: detail.claim.number, reference });
    await tellEmployee(db, platform, detail.claim.id, 'paid');
    res.json(detail);
  });

  app.get('/api/expenses/handover', (_req, res) => {
    res.json({ claims: claimsToHandOver(db) });
  });

  app.get('/api/expenses/export.csv', (req, res) => {
    const status = req.query.status === 'paid' ? 'paid' : 'approved';
    const date = (v: unknown, field: string): string | undefined => {
      if (v === undefined || v === '') return undefined;
      if (!isCalendarDay(v)) throw new DomainError(422, 'Validation failed', [{ field, message: `${field} must be a date in YYYY-MM-DD format` }]);
      return v;
    };
    const from = date(req.query.from, 'from');
    const to = date(req.query.to, 'to');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="expenses-${status}${from ? `-${from}` : ''}${to ? `_${to}` : ''}.csv"`);
    res.send(payrollCsv(db, { status, from, to }));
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
