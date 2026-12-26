import { msg } from '../shared/i18n.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError, rowsOf } from './request-errors.js';
import type Database from 'better-sqlite3';
import { UNITS, type FieldError, type Supplier, type Unit } from '../shared/types.js';
import { isValidGtin } from '../shared/barcode.js';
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
import { stockCsv } from './csv.js';
import { cancelGoodsIssue, recordGoodsIssue } from './goods-issues.js';
import { recordGoodsReceipt } from './goods-receipts.js';
import { pageOr422 } from './paging.js';
import { listReservations, releaseReservations, setReservations } from './reservations.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import {
  DomainError,
  movementHistory,
  recordAdjustment,
  recordReceipt,
  stockByWarehouse,
  stockOverview,
  stockOverviewPage,
  transfer,
  round3,
} from './ledger.js';
import {
  closePurchaseOrder,
  createPurchaseOrder,
  deleteDraft,
  listPurchaseOrdersPage,
  markOrdered,
  purchaseOrderDetail,
  receivePurchaseOrder,
} from './purchase-orders.js';
import { saveSupplier, saveWarehouse } from './sites.js';
import { eraseSupplierContact } from './erase.js';
import { inboxHandler } from './inbox.js';
import { collectInbox } from './inbox-rules.js';
import { MODULE_SLUG as INBOX_MODULE, accessPolicy } from './access.js';
import { inReadersLanguage } from './language.js';
import { mountMcp } from './mcp.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';
import { COOKIE_NAME } from './auth.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function id(raw: unknown, field: string, errors: FieldError[]): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) errors.push({ field, message: `${field} must be a positive integer id` });
  return n;
}

function quantity(raw: unknown, field: string, errors: FieldError[], allowNegative = false): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (typeof raw === 'boolean' || raw === '' || raw === undefined || raw === null || Number.isNaN(n) || !Number.isFinite(n)) {
    errors.push({ field, message: `${field} must be a number` });
    return NaN;
  }
  if (!allowNegative && n <= 0) errors.push({ field, message: `${field} must be greater than zero` });
  if (allowNegative && n === 0) errors.push({ field, message: `${field} must not be zero` });
  // Levels are kept to three decimals; a fourth would be lost without a word.
  if (round3(n) !== n) errors.push({ field, message: `${field} takes at most three decimals` });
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

interface ProductInput {
  sku: string;
  name: string;
  unit: Unit;
  reorder_point: number;
  barcode: string | null;
}

function validateProduct(input: Record<string, unknown>): ProductInput {
  const errors: FieldError[] = [];
  const sku = typeof input.sku === 'string' ? input.sku.trim() : '';
  if (sku === '') errors.push({ field: 'sku', message: 'SKU is required' });
  else if (!/^[A-Z0-9-]{2,32}$/.test(sku)) {
    errors.push({ field: 'sku', message: 'SKU must be 2–32 uppercase letters, digits or dashes' });
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  const unit = (input.unit ?? 'pcs') as Unit;
  if (!UNITS.includes(unit)) errors.push({ field: 'unit', message: `Unit must be one of: ${UNITS.join(', ')}` });
  const reorder = input.reorder_point === undefined || input.reorder_point === null || input.reorder_point === ''
    ? 0
    : Number(input.reorder_point);
  if (Number.isNaN(reorder) || reorder < 0) {
    errors.push({ field: 'reorder_point', message: 'Reorder point must be a number ≥ 0' });
  }
  // Spaces as printed under the bars are dropped; the check digit is what a
  // scanner verifies, so a typo is refused here rather than at the till.
  let barcode: string | null = null;
  if (input.barcode !== undefined && input.barcode !== null && input.barcode !== '') {
    const raw = typeof input.barcode === 'string' ? input.barcode.replace(/\s+/g, '') : '';
    if (!isValidGtin(raw)) {
      errors.push({ field: 'barcode', message: 'Barcode must be an EAN-13, EAN-8, UPC-A or GTIN-14 with a valid check digit' });
    } else barcode = raw;
  }
  if (errors.length > 0) fail(errors);
  return { sku, name, unit, reorder_point: reorder, barcode };
}

/** One barcode, one product — named as such rather than as a SKU clash. */
function assertBarcodeFree(db: Database.Database, barcode: string | null, ownId: number | null): void {
  if (barcode === null) return;
  const other = db.prepare('SELECT sku FROM products WHERE barcode = ? AND id IS NOT ?').get(barcode, ownId) as { sku: string } | undefined;
  if (other) fail([{ field: 'barcode', message: `Barcode ${barcode} already belongs to ${other.sku}` }]);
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

/** A row id from the path; -1 (found nowhere, so 404) for anything else. */
function rowId(raw: unknown): number {
  return typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : -1;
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

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

  // What this module looks like on a shell's board (shared/summary.ts).
  // What waits for one person here — for a shell's badge and "Waiting for
  // you" page (server/inbox.ts, shared/summary.ts). The stack token only.
  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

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

  // Issue goods for a delivery in another module (MOD-17). Idempotent on
  // (source, reference); all or nothing; the person comes from the caller.
  app.post('/api/goods-issues', (req, res) => {
    requireServiceToken(req, 'transfer');
    const input = body(req);
    const errors: FieldError[] = [];
    const text = (field: string, max: number): string => {
      const v = input[field];
      if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
        errors.push({ field, message: `${field} is required (max ${max} characters)` });
        return '';
      }
      return v.trim();
    };
    const source = text('source', 60);
    const reference = text('reference', 60);
    const warehouseCode = text('warehouse_code', 30);
    const actor = text('actor', 200);
    const raw = rowsOf(input.lines);
    const lines = raw.map((line, i) => {
      const sku = typeof line.sku === 'string' ? line.sku.trim() : '';
      if (sku === '') errors.push({ field: `lines[${i}].sku`, message: 'sku is required' });
      return { sku, quantity: quantity(line.quantity, `lines[${i}].quantity`, errors) };
    });
    if (errors.length > 0) fail(errors);
    const orderReference = typeof input.order_reference === 'string' && input.order_reference.trim() !== '' ? input.order_reference.trim().slice(0, 60) : null;
    const { issue, replayed } = recordGoodsIssue(db, { source, reference, warehouseCode, actor, lines, orderReference });
    if (!replayed) {
      void platform.audit({ actor, action: 'stock.goods_issue', resource: `goods_issue:${source}:${reference}`, metadata: { warehouse: warehouseCode, lines: issue.lines } });
    }
    res.status(replayed ? 200 : 201).json({ ...issue, replayed });
  });

  // The delivery note was cancelled in MOD-17: its goods go back on the shelf.
  app.post('/api/goods-issues/cancel', (req, res) => {
    requireServiceToken(req, 'transfer');
    const input = body(req);
    const errors: FieldError[] = [];
    const text = (field: string, max: number): string => {
      const v = input[field];
      if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
        errors.push({ field, message: `${field} is required (max ${max} characters)` });
        return '';
      }
      return v.trim();
    };
    const [source, reference, actor] = [text('source', 60), text('reference', 60), text('actor', 200)];
    if (errors.length > 0) fail(errors);
    const { booked, issue, replayed } = cancelGoodsIssue(db, { source, reference, actor });
    if (issue && !replayed) {
      void platform.audit({ actor, action: 'stock.goods_issue_cancelled', resource: `goods_issue:${source}:${reference}`, metadata: { warehouse: issue.warehouse_code, lines: issue.lines } });
    }
    res.json({ booked, replayed });
  });

  // Receive goods for a purchase order in another module (MOD-06). The mirror
  // of the goods issue above: idempotent on (source, reference), all or nothing.
  app.post('/api/goods-receipts', (req, res) => {
    requireServiceToken(req, 'transfer');
    const input = body(req);
    const errors: FieldError[] = [];
    const text = (field: string, max: number): string => {
      const v = input[field];
      if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
        errors.push({ field, message: `${field} is required (max ${max} characters)` });
        return '';
      }
      return v.trim();
    };
    const source = text('source', 60);
    const reference = text('reference', 60);
    const warehouseCode = text('warehouse_code', 30);
    const actor = text('actor', 200);
    const raw = rowsOf(input.lines);
    const lines = raw.map((line, i) => {
      const sku = typeof line.sku === 'string' ? line.sku.trim() : '';
      if (sku === '') errors.push({ field: `lines[${i}].sku`, message: 'sku is required' });
      return { sku, quantity: quantity(line.quantity, `lines[${i}].quantity`, errors) };
    });
    if (errors.length > 0) fail(errors);
    const { receipt, replayed } = recordGoodsReceipt(db, { source, reference, warehouseCode, actor, lines });
    if (!replayed) {
      void platform.audit({ actor, action: 'stock.goods_receipt', resource: `goods_receipt:${source}:${reference}`, metadata: { warehouse: warehouseCode, lines: receipt.lines } });
    }
    res.status(replayed ? 200 : 201).json({ ...receipt, replayed });
  });

  // Reserve stock for an order (MOD-17): PUT the order's article lines, as a
  // whole — idempotent, and what is no longer on it is released. Accepted
  // even when stock is short; the shortage comes back per product.
  app.put('/api/reservations', (req, res) => {
    requireServiceToken(req, 'transfer');
    const input = body(req);
    const errors: FieldError[] = [];
    const text = (field: string, max: number): string => {
      const v = input[field];
      if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
        errors.push({ field, message: `${field} is required (max ${max} characters)` });
        return '';
      }
      return v.trim();
    };
    const source = text('source', 60);
    const reference = text('reference', 60);
    const warehouseCode = text('warehouse_code', 30);
    const actor = text('actor', 200);
    const raw = rowsOf(input.lines);
    const lines = raw.map((line, i) => {
      const sku = typeof line.sku === 'string' ? line.sku.trim() : '';
      if (sku === '') errors.push({ field: `lines[${i}].sku`, message: 'sku is required' });
      return { sku, quantity: quantity(line.quantity, `lines[${i}].quantity`, errors) };
    });
    if (errors.length > 0) fail(errors);
    const outcome = setReservations(db, { source, reference, warehouseCode, actor, lines });
    void platform.audit({ actor, action: 'stock.reserved', resource: `reservation:${source}:${reference}`, metadata: { warehouse: warehouseCode, lines, short: outcome.short } });
    res.json(outcome);
  });

  // Release everything an order reserved (it was cancelled). Idempotent.
  app.post('/api/reservations/release', (req, res) => {
    requireServiceToken(req, 'transfer');
    const { source, reference, actor } = body(req);
    if (typeof source !== 'string' || typeof reference !== 'string' || typeof actor !== 'string' || !source || !reference || !actor.trim()) {
      fail([{ field: 'reference', message: 'source, reference and actor are required' }]);
    }
    const released = releaseReservations(db, source as string, reference as string, (actor as string).trim());
    if (released > 0) void platform.audit({ actor: (actor as string).trim(), action: 'stock.released', resource: `reservation:${source}:${reference}` });
    res.json({ released });
  });

  // The warehouses, for a caller's settings screen to choose the one it issues from.
  app.get('/api/goods-issues/warehouses', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json({ warehouses: db.prepare('SELECT code, name FROM warehouses ORDER BY id').all() });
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
    res.json({ username: actorOf(res, auth), access: accessOf(res) });
  });

  app.get('/api/warehouses', (_req, res) => {
    res.json({ warehouses: db.prepare('SELECT * FROM warehouses ORDER BY id').all() });
  });

  app.post('/api/warehouses', (req, res) => {
    const warehouse = saveWarehouse(db, null, body(req));
    void platform.audit({ actor: actorOf(res, auth), action: 'warehouse.created', resource: `warehouse:${warehouse.id}`, after: warehouse });
    res.status(201).json(warehouse);
  });

  app.put('/api/warehouses/:id', (req, res) => {
    const warehouse = saveWarehouse(db, rowId(req.params.id), body(req));
    void platform.audit({ actor: actorOf(res, auth), action: 'warehouse.updated', resource: `warehouse:${warehouse.id}`, after: warehouse });
    res.json(warehouse);
  });

  /** The trail cannot forget, so the address of a person is not told to it. */
  const onTheTrail = ({ id, name }: Supplier) => ({ id, name });

  app.get('/api/suppliers', (_req, res) => {
    res.json({ suppliers: db.prepare('SELECT * FROM suppliers ORDER BY name').all() });
  });

  app.post('/api/suppliers', (req, res) => {
    const supplier = saveSupplier(db, null, body(req));
    void platform.audit({ actor: actorOf(res, auth), action: 'supplier.created', resource: `supplier:${supplier.id}`, after: onTheTrail(supplier) });
    res.status(201).json(supplier);
  });

  app.put('/api/suppliers/:id', (req, res) => {
    const supplier = saveSupplier(db, rowId(req.params.id), body(req));
    void platform.audit({ actor: actorOf(res, auth), action: 'supplier.updated', resource: `supplier:${supplier.id}`, after: onTheTrail(supplier) });
    res.json(supplier);
  });

  // Erasing the person behind a supplier (server/erase.ts). `erasure` looks, `erase-contact` does it.
  const eraseContact = (id: number, dryRun: boolean) => {
    const report = eraseSupplierContact(db, id, { today: new Date().toISOString().slice(0, 10), dryRun });
    report.not_reached.push(msg('MOD-06 and MOD-04 keep their own suppliers: erase the contact there too.'));
    return report;
  };

  app.get('/api/suppliers/:id/erasure', (req, res) => {
    res.json(eraseContact(rowId(req.params.id), true));
  });

  app.post('/api/suppliers/:id/erase-contact', (req, res) => {
    const supplierId = rowId(req.params.id);
    const report = eraseContact(supplierId, false);
    void platform.audit({ actor: actorOf(res, auth), action: 'supplier.contact_erased', resource: `supplier:${supplierId}`, metadata: { fields: report.fields, documents: report.erased } });
    res.json(report);
  });

  // ── Stock overview + CSV export ──────────────────────────────────────
  const overviewOpts = (req: Request) => ({
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    lowOnly: req.query.low === '1' || req.query.low === 'true',
  });

  app.get('/api/stock', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...stockOverviewPage(db, overviewOpts(req), page), ...page });
  });

  app.get('/api/stock/export.csv', (req, res) => {
    const warehouses = db.prepare('SELECT * FROM warehouses ORDER BY id').all() as {
      id: number;
      code: string;
      name: string;
    }[];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stock-levels.csv"');
    res.send(stockCsv(warehouses, stockOverview(db, overviewOpts(req))));
  });

  // What is promised to orders, with what is still reserved (derived).
  app.get('/api/reservations', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listReservations(db, page), ...page });
  });

  // ── Products ─────────────────────────────────────────────────────────
  app.get('/api/products', (_req, res) => {
    res.json({ products: db.prepare('SELECT * FROM products ORDER BY sku').all() });
  });

  app.post('/api/products', (req, res) => {
    const values = validateProduct(body(req));
    assertBarcodeFree(db, values.barcode, null);
    const info = db
      .prepare('INSERT INTO products (sku, name, unit, reorder_point, barcode) VALUES (?, ?, ?, ?, ?)')
      .run(values.sku, values.name, values.unit, values.reorder_point, values.barcode);
    void platform.audit({ actor: actorOf(res, auth), action: 'product.created', resource: `product:${info.lastInsertRowid}`, after: values });
    res.status(201).json(db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid));
  });

  // What a scan resolves to: the product whose GTIN or SKU it is. Scanners
  // type the code and Enter, so the screens send whatever was read.
  app.get('/api/products/lookup', (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (code === '') fail([{ field: 'code', message: 'code is required' }]);
    const product =
      db.prepare('SELECT * FROM products WHERE barcode = ?').get(code.replace(/\s+/g, '')) ??
      db.prepare('SELECT * FROM products WHERE sku = ?').get(code.toUpperCase());
    if (!product) throw new DomainError(404, `No product with barcode or SKU ${code}`);
    res.json({ product });
  });

  app.get('/api/products/:id', (req, res) => {
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!product) throw new DomainError(404, 'Product not found');
    res.json({ product, stock: stockByWarehouse(db, Number(req.params.id)) });
  });

  app.put('/api/products/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM products WHERE id = ?').get(req.params.id);
    if (!existing) throw new DomainError(404, 'Product not found');
    const values = validateProduct(body(req));
    assertBarcodeFree(db, values.barcode, Number(req.params.id));
    db.prepare('UPDATE products SET sku = ?, name = ?, unit = ?, reorder_point = ?, barcode = ? WHERE id = ?').run(
      values.sku,
      values.name,
      values.unit,
      values.reorder_point,
      values.barcode,
      req.params.id,
    );
    void platform.audit({ actor: actorOf(res, auth), action: 'product.updated', resource: `product:${req.params.id}`, after: values });
    res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id));
  });

  app.delete('/api/products/:id', (req, res) => {
    const existing = db.prepare('SELECT id FROM products WHERE id = ?').get(req.params.id);
    if (!existing) throw new DomainError(404, 'Product not found');
    const used = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM movements WHERE product_id = @id)
               + (SELECT COUNT(*) FROM purchase_order_lines WHERE product_id = @id)
               + (SELECT COUNT(*) FROM reservations WHERE product_id = @id) AS n`,
      )
      .get({ id: req.params.id }) as { n: number };
    if (used.n > 0) {
      throw new DomainError(409, 'Product has ledger movements, purchase order lines or reservations and cannot be deleted');
    }
    db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
    void platform.audit({ actor: actorOf(res, auth), action: 'product.deleted', resource: `product:${req.params.id}` });
    res.json({ ok: true });
  });

  app.get('/api/products/:id/movements', (req, res) => {
    const existing = db.prepare('SELECT id FROM products WHERE id = ?').get(req.params.id);
    if (!existing) throw new DomainError(404, 'Product not found');
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...movementHistory(db, Number(req.params.id), page), ...page });
  });

  // ── Ledger movements ─────────────────────────────────────────────────
  app.post('/api/movements', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const type = input.type;
    if (type !== 'receipt' && type !== 'adjustment') {
      fail([{ field: 'type', message: 'Type must be "receipt" or "adjustment" (transfers: POST /api/transfers, PO receipts: receive the purchase order)' }]);
    }
    const productId = id(input.product_id, 'product_id', errors);
    const warehouseId = id(input.warehouse_id, 'warehouse_id', errors);
    const qty = quantity(input.quantity, 'quantity', errors, type === 'adjustment');
    const reference = optText(input.reference, 'reference', errors, 60);
    const note = optText(input.note, 'note', errors, 500);
    if (errors.length > 0) fail(errors);

    const movementInput = { productId, warehouseId, quantity: qty, reference, note, actor: actorOf(res, auth) };
    const movementId =
      type === 'receipt' ? recordReceipt(db, movementInput) : recordAdjustment(db, movementInput);
    void platform.audit({ actor: actorOf(res, auth), action: `stock.${type}`, resource: `product:${productId}`, metadata: { warehouse_id: warehouseId, quantity: qty } });
    res.status(201).json(db.prepare('SELECT * FROM movements WHERE id = ?').get(movementId));
  });

  app.post('/api/transfers', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const productId = id(input.product_id, 'product_id', errors);
    const fromWarehouseId = id(input.from_warehouse_id, 'from_warehouse_id', errors);
    const toWarehouseId = id(input.to_warehouse_id, 'to_warehouse_id', errors);
    const qty = quantity(input.quantity, 'quantity', errors);
    const reference = optText(input.reference, 'reference', errors, 60);
    const note = optText(input.note, 'note', errors, 500);
    if (errors.length > 0) fail(errors);

    const result = transfer(db, { productId, fromWarehouseId, toWarehouseId, quantity: qty, reference, note, actor: actorOf(res, auth) });
    void platform.audit({ actor: actorOf(res, auth), action: 'stock.transfer', resource: `product:${productId}`, metadata: { from_warehouse_id: fromWarehouseId, to_warehouse_id: toWarehouseId, quantity: qty } });
    res.status(201).json({ ok: true, ...result });
  });

  // ── Purchase orders ──────────────────────────────────────────────────
  app.get('/api/purchase-orders', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listPurchaseOrdersPage(db, page), ...page });
  });

  app.post('/api/purchase-orders', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const supplierId = id(input.supplier_id, 'supplier_id', errors);
    const rawLines = rowsOf(input.lines);
    if (rawLines.length === 0) errors.push({ field: 'lines', message: 'At least one line is required' });
    const lines = rawLines.map((line, i) => ({
      productId: id(line.product_id, `lines[${i}].product_id`, errors),
      quantity: quantity(line.quantity, `lines[${i}].quantity`, errors),
    }));
    if (errors.length > 0) fail(errors);

    const poId = createPurchaseOrder(db, { supplierId, lines });
    void platform.audit({ actor: actorOf(res, auth), action: 'purchase_order.created', resource: `purchase_order:${poId}` });
    res.status(201).json(purchaseOrderDetail(db, poId));
  });

  app.get('/api/purchase-orders/:id', (req, res) => {
    res.json(purchaseOrderDetail(db, Number(req.params.id)));
  });

  app.post('/api/purchase-orders/:id/order', (req, res) => {
    markOrdered(db, Number(req.params.id));
    void platform.audit({ actor: actorOf(res, auth), action: 'purchase_order.ordered', resource: `purchase_order:${req.params.id}` });
    res.json(purchaseOrderDetail(db, Number(req.params.id)));
  });

  app.post('/api/purchase-orders/:id/receive', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const warehouseId = id(input.warehouse_id, 'warehouse_id', errors);
    const rawLines = rowsOf(input.lines);
    // Lines left empty / at 0 in the receive form are simply skipped.
    const lines = rawLines
      .filter((line) => !(line.quantity === undefined || line.quantity === null || line.quantity === '' || Number(line.quantity) === 0))
      .map((line, i) => ({
        lineId: id(line.line_id, `lines[${i}].line_id`, errors),
        quantity: quantity(line.quantity, `lines[${i}].quantity`, errors),
      }));
    if (errors.length > 0) fail(errors);

    receivePurchaseOrder(db, Number(req.params.id), { warehouseId, lines, actor: actorOf(res, auth) });
    void platform.audit({ actor: actorOf(res, auth), action: 'purchase_order.received', resource: `purchase_order:${req.params.id}`, metadata: { warehouse_id: warehouseId, lines } });
    res.json(purchaseOrderDetail(db, Number(req.params.id)));
  });

  app.post('/api/purchase-orders/:id/close', (req, res) => {
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 500)?.trim() ?? '';
    if (reason === '' && errors.length === 0) errors.push({ field: 'reason', message: 'A reason is required' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    closePurchaseOrder(db, Number(req.params.id), reason, actor);
    void platform.audit({ actor, action: 'purchase_order.closed', resource: `purchase_order:${req.params.id}`, metadata: { reason } });
    res.json(purchaseOrderDetail(db, Number(req.params.id)));
  });

  app.delete('/api/purchase-orders/:id', (req, res) => {
    deleteDraft(db, Number(req.params.id));
    void platform.audit({ actor: actorOf(res, auth), action: 'purchase_order.deleted', resource: `purchase_order:${req.params.id}` });
    res.json({ ok: true });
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
    if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
      res.status(422).json({
        error: 'Validation failed',
        details: [{ field: 'sku', message: 'Value must be unique' }],
      });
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
