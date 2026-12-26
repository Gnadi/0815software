import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { houseLanguage, inReadersLanguage, t } from './language.js';
import { isCalendarDay, requestError, rowsOf } from './request-errors.js';
import type Database from 'better-sqlite3';
import { countryOfVatId, standardVatRate, vatRatesFor } from '../shared/vat.js';
import {
  STATUSES,
  type DashboardStats,
  type FieldError,
  type OfferFollowup,
  type OfferStatus,
  type PublicOffer,
} from '../shared/types.js';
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
import type { SellerConfig } from './config.js';
import { offersCsv } from './csv.js';
import { createHandoff, isRedeemPath, requestedAccess, signOutResponse } from './handoff.js';
import { DealFetchError, noopPlatform, type PlatformHooks } from './platform.js';
import { parseSummaryContext } from '../shared/summary.js';
import { readPage } from './paging.js';
import { moduleSummary } from './summary.js';
import { offerTransfer } from './transfer-export.js';
import { importTransfer } from './transfer-import.js';
import type { DocumentTransfer } from '../shared/transfer.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import {
  createDraft,
  decideOffer,
  deleteDraft,
  languageOf,
  senderOf,
  DomainError,
  finalizeOffer,
  FOLLOWUP_KINDS,
  getCustomer,
  listOffers,
  listOffersPage,
  nowIso,
  offerDetail,
  recordFollowup,
  reviseOffer,
  todayIso,
  updateDraft,
  withdrawOffer,
  type LineInput,
  type OfferInput,
} from './offers.js';
import { writerIn } from './document-language.js';
import { renderOfferPdf } from './pdf.js';
import { verifyOfferToken } from './tokens.js';
import { likeTerm } from './offers.js';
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

function id(raw: unknown, field: string, errors: FieldError[]): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) errors.push({ field, message: `${field} must be a positive integer id` });
  return num;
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

function optDate(raw: unknown, field: string, errors: FieldError[]): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!isCalendarDay(raw)) {
    errors.push({ field, message: `${field} must be a date in YYYY-MM-DD format` });
    return null;
  }
  return raw;
}

interface CustomerInput {
  name: string;
  contact_person: string | null;
  email: string | null;
  vat_id: string | null;
  address: string | null;
}

function validateCustomer(input: Record<string, unknown>): CustomerInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  const contact_person = optText(input.contact_person, 'contact_person', errors, 120);
  const email = optText(input.email, 'email', errors, 160);
  if (email !== null && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
    errors.push({ field: 'email', message: 'Email must look like an email address' });
  }
  const vat_id = optText(input.vat_id, 'vat_id', errors, 32);
  const address = optText(input.address, 'address', errors, 400);
  if (errors.length > 0) fail(errors);
  return { name, contact_person, email, vat_id, address };
}

function validateOffer(input: Record<string, unknown>, rates: readonly number[]): OfferInput {
  const errors: FieldError[] = [];
  const customerId = id(input.customer_id, 'customer_id', errors);
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title === '' || title.length > 160) errors.push({ field: 'title', message: 'Title is required (max 160 characters)' });
  const validUntil = optDate(input.valid_until, 'valid_until', errors);
  const intro = optText(input.intro, 'intro', errors, 1000);
  const terms = optText(input.terms, 'terms', errors, 1000);

  const rawLines = rowsOf(input.lines);
  if (rawLines.length === 0) errors.push({ field: 'lines', message: 'At least one line item is required' });
  const lines: LineInput[] = rawLines.map((line, i) => {
    const description = typeof line.description === 'string' ? line.description.trim() : '';
    if (description === '' || description.length > 200) {
      errors.push({ field: `lines[${i}].description`, message: 'Description is required (max 200 characters)' });
    }
    const quantity = Number(line.quantity);
    if (typeof line.quantity === 'boolean' || line.quantity === '' || line.quantity === null || line.quantity === undefined ||
        Number.isNaN(quantity) || !Number.isFinite(quantity) || quantity <= 0 || quantity > 1_000_000) {
      errors.push({ field: `lines[${i}].quantity`, message: 'Quantity must be a number greater than zero' });
    }
    const unitPriceCents = Number(line.unit_price_cents);
    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0 || unitPriceCents > 100_000_000) {
      errors.push({ field: `lines[${i}].unit_price_cents`, message: 'Unit price must be a non-negative integer amount in cents' });
    }
    const vatRate = Number(line.vat_rate);
    if (!rates.includes(vatRate)) {
      errors.push({ field: `lines[${i}].vat_rate`, message: `VAT rate must be one of: ${rates.join(', ')}` });
    }
    let discountPercent = 0;
    if (line.discount_percent !== undefined && line.discount_percent !== null && line.discount_percent !== '') {
      discountPercent = Number(line.discount_percent);
      if (Number.isNaN(discountPercent) || !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
        errors.push({ field: `lines[${i}].discount_percent`, message: 'Discount must be a percentage between 0 and 100' });
      }
    }
    return { description, quantity, unitPriceCents, vatRate, discountPercent };
  });
  if (errors.length > 0) fail(errors);
  return { customerId, title, validUntil, intro, terms, lines };
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  auth: AuthConfig;
  seller: SellerConfig;
  publicBaseUrl?: string;
  /** Injectable clock returning today's date "YYYY-MM-DD". Defaults to today in the business time zone. */
  clock?: () => string;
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
   * Which credentials the login form should name, served as-is from
   * GET /api/auth-mode. Defaults to this module's own — the standalone case.
   */
  loginMode?: LoginMode;
  /**
   * The modules that may ask this one for something (PEER_CALLERS, server/peer-callers.ts). When set, it is the
   * only credential that opens GET /api/offers/:number/transfer — the
   * machine-to-machine hand-off to whatever bills an accepted offer, the
   * shell summary, and the two handoff routes. Unset means all of them are
   * closed, which is the standalone default.
   */
  serviceToken?: PeerTokens;
  /**
   * The shell origins allowed to embed this module and to sign users into it
   * (SHELL_ORIGIN). Empty — the default — leaves the handoff routes unmounted
   * entirely and keeps `X-Frame-Options: DENY` in `hardening.ts`. A list, so a
   * stack can run both MOD-15 Workspace and MOD-16 Mosaic.
   */
  shellOrigins?: string[];
  /** MCP_ALLOWED (server/mcp.ts). Default true: the admin decides in the screen. */
  mcpAllowed?: boolean;
}

/** The local address is one free-text field; PS-11 wants discrete lines. */
function addressToLines(address: string | null): string[] {
  return (address ?? '')
    .split(/\r?\n|,\s*/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function createApp({ db, hardening, auth, seller, publicBaseUrl, clock, staticDir, platform = noopPlatform, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [], mcpAllowed = true }: AppOptions): express.Express {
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
  const today = (): string => (clock ? clock() : todayIso());
  // Timestamp for audit events. With an injected clock we anchor events to
  // noon of the clock date so the whole timeline stays coherent with the
  // (clock-dated) sent_at; in production it is the real wall-clock time.
  const stamp = (): string => (clock ? `${clock()}T12:00:00Z` : nowIso());
  const detailCtx = () => ({ today: today(), secret: auth.secret, publicBaseUrl });

  function offerByRef(ref: string): number {
    const row = db.prepare('SELECT id FROM offers WHERE number = ?').get(ref) as { id: number } | undefined;
    if (!row) throw new DomainError(404, 'Offer not found');
    return row.id;
  }

  /**
   * The PS-11 party behind an offer's customer, when this stack has one.
   *
   * Null covers both "PS-11 is not wired" and "this customer predates the
   * link", and an importer handles both the same way — it falls back to
   * matching the party by the identity fields the transfer carries.
   */
  function partyIdForOffer(offerNumber: string): number | null {
    const row = db
      .prepare(
        `SELECT c.party_id AS party_id FROM offers o
         JOIN customers c ON c.id = o.customer_id
         WHERE o.number = ?`,
      )
      .get(offerNumber) as { party_id: number | null } | undefined;
    return row?.party_id ?? null;
  }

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

  // ── Public acceptance link (no login) ────────────────────────────────
  function publicOffer(ref: string, token: unknown): PublicOffer {
    // Wrong/missing token → the same 404 as an unknown ref, so refs leak nothing.
    if (!verifyOfferToken(auth.secret, ref, token)) throw new DomainError(404, 'Offer not found');
    const detail = offerDetail(db, offerByRef(ref), { today: today() });
    return {
      number: detail.number!,
      title: detail.title,
      status: detail.status,
      expired: detail.expired,
      valid_until: detail.valid_until!,
      intro: detail.intro,
      terms: detail.terms,
      seller_name: seller.name,
      customer_name: detail.customer_name,
      net_cents: detail.net_cents,
      vat_cents: detail.vat_cents,
      gross_cents: detail.gross_cents,
      discount_cents: detail.discount_cents,
      lines: detail.lines,
      vat_breakdown: detail.vat_breakdown,
      decidable: detail.status === 'sent',
    };
  }

  app.get('/api/public/offers/:ref', (req, res) => {
    res.json(publicOffer(req.params.ref, req.query.token));
  });

  app.post('/api/public/offers/:ref/accept', (req, res) => {
    const ref = req.params.ref;
    const token = req.query.token ?? body(req).token;
    if (!verifyOfferToken(auth.secret, ref, token)) throw new DomainError(404, 'Offer not found');
    const errors: FieldError[] = [];
    const note = optText(body(req).note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    decideOffer(db, offerByRef(ref), 'accepted', { actor: 'customer', note, today: today(), at: stamp() });
    res.json(publicOffer(ref, token));
  });

  app.post('/api/public/offers/:ref/reject', (req, res) => {
    const ref = req.params.ref;
    const token = req.query.token ?? body(req).token;
    if (!verifyOfferToken(auth.secret, ref, token)) throw new DomainError(404, 'Offer not found');
    const errors: FieldError[] = [];
    const note = optText(body(req).note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    decideOffer(db, offerByRef(ref), 'rejected', { actor: 'customer', note, today: today(), at: stamp() });
    res.json(publicOffer(ref, token));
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

  // Hand an accepted offer to whatever bills it. The response is the neutral
  // shape in shared/transfer.ts — no MOD-13 ids, statuses or internals — so the
  // transport can be re-pointed without changing what crosses the wire.
  app.get('/api/offers/:number/transfer', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json(offerTransfer(db, req.params.number, { today: today(), partyId: partyIdForOffer(req.params.number) }));
  });

  // What became of it: MOD-17 confirmed it as an order, MOD-04 billed it — or
  // that invoice is gone again. For the offer's history and the "ready to
  // bill" list; nothing here decides on it. Idempotent.
  app.post('/api/offers/:number/followups', (req, res) => {
    requireServiceToken(req, 'transfer');
    const { kind, reference, actor } = body(req);
    const errors: FieldError[] = [];
    if (!FOLLOWUP_KINDS.some((k) => k === kind)) errors.push({ field: 'kind', message: `must be one of: ${FOLLOWUP_KINDS.join(', ')}` });
    if (typeof reference !== 'string' || reference.trim() === '' || reference.length > 200) errors.push({ field: 'reference', message: 'reference is required — what became of the offer' });
    if (typeof actor !== 'string' || actor.trim() === '') errors.push({ field: 'actor', message: 'actor is required — the person who did it' });
    if (errors.length > 0) fail(errors);
    const followups = recordFollowup(db, req.params.number, {
      kind: kind as OfferFollowup['kind'],
      reference: (reference as string).trim(),
      actor: (actor as string).trim(),
      at: stamp(),
    });
    res.json({ followups });
  });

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
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>), { today: today() }));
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

  // ── Dashboard ────────────────────────────────────────────────────────
  app.get('/api/stats', (req, res) => {
    const period = Number(req.query.period) || Number(today().slice(0, 4));
    const rows = listOffers(db, {}, today()).filter((r) => {
      const year = Number((r.sent_at ?? r.created_at).slice(0, 4));
      return year === period;
    });
    const sum = (pred: (s: OfferStatus) => boolean) =>
      rows.filter((r) => pred(r.status)).reduce((acc, r) => acc + r.gross_cents, 0);
    const count = (pred: (s: OfferStatus) => boolean) => rows.filter((r) => pred(r.status)).length;
    const acceptedCount = count((s) => s === 'accepted');
    const rejectedCount = count((s) => s === 'rejected');
    const decided = acceptedCount + rejectedCount;
    const stats: DashboardStats = {
      period,
      open_count: count((s) => s === 'sent'),
      open_value_cents: sum((s) => s === 'sent'),
      expired_count: count((s) => s === 'expired'),
      expired_value_cents: sum((s) => s === 'expired'),
      accepted_count: acceptedCount,
      accepted_value_cents: sum((s) => s === 'accepted'),
      rejected_count: rejectedCount,
      rejected_value_cents: sum((s) => s === 'rejected'),
      win_rate_pct: decided === 0 ? 0 : Math.round((acceptedCount / decided) * 100),
    };
    res.json(stats);
  });

  // ── Customers ────────────────────────────────────────────────────────
  app.get('/api/customers', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const includeArchived = req.query.archived === '1' || req.query.archived === 'true';
    const customers = db
      .prepare(
        `SELECT c.*, COUNT(o.id) AS offer_count
         FROM customers c LEFT JOIN offers o ON o.customer_id = c.id
         WHERE 1 = 1
         ${includeArchived ? '' : 'AND c.archived_at IS NULL'}
         ${search ? 'AND (c.name LIKE @s ESCAPE \'\\\' OR c.email LIKE @s ESCAPE \'\\\' OR c.vat_id LIKE @s ESCAPE \'\\\' OR c.contact_person LIKE @s ESCAPE \'\\\')' : ''}
         GROUP BY c.id ORDER BY c.archived_at IS NOT NULL, c.name`,
      )
      .all(search ? { s: likeTerm(search) } : {});
    res.json({ customers });
  });

  app.post('/api/customers', (req, res) => {
    const values = validateCustomer(body(req));
    const info = db
      .prepare(
        'INSERT INTO customers (name, contact_person, email, vat_id, address, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(values.name, values.contact_person, values.email, values.vat_id, values.address, nowIso());
    const localId = Number(info.lastInsertRowid);
    // Register the customer with PS-11 so another module billing them resolves
    // the same party, and KEEP the id this time. It is what lets a shell filter
    // this module down to one customer, and what lets an exported transfer NAME
    // the party instead of merely describing it well enough to be re-matched.
    //
    // Still best-effort and still off the request path: the local row above is
    // already committed, null is the standalone answer, and a PS-11 outage
    // costs the link, never the customer.
    void platform
      .resolveParty({
        name: values.name,
        contactPerson: values.contact_person,
        email: values.email,
        vatId: values.vat_id,
        addressLines: addressToLines(values.address),
        localId,
      })
      .then((partyId) => {
        if (partyId !== null) db.prepare('UPDATE customers SET party_id = ? WHERE id = ?').run(partyId, localId);
      })
      .catch(() => {
        /* resolveParty logs its own failures; an unlinked customer is valid */
      });
    res.status(201).json(db.prepare('SELECT * FROM customers WHERE id = ?').get(localId));
  });

  app.get('/api/customers/:id', (req, res) => {
    res.json(getCustomer(db, Number(req.params.id)));
  });

  app.put('/api/customers/:id', (req, res) => {
    getCustomer(db, Number(req.params.id));
    const values = validateCustomer(body(req));
    db.prepare(
      'UPDATE customers SET name = ?, contact_person = ?, email = ?, vat_id = ?, address = ? WHERE id = ?',
    ).run(values.name, values.contact_person, values.email, values.vat_id, values.address, req.params.id);
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
  });

  app.delete('/api/customers/:id', (req, res) => {
    getCustomer(db, Number(req.params.id));
    const used = db
      .prepare('SELECT COUNT(*) AS n FROM offers WHERE customer_id = ?')
      .get(req.params.id) as { n: number };
    if (used.n > 0) {
      throw new DomainError(409, 'Customer has offers and cannot be deleted — archive it instead');
    }
    db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/customers/:id/archive', (req, res) => {
    getCustomer(db, Number(req.params.id));
    db.prepare('UPDATE customers SET archived_at = ? WHERE id = ?').run(nowIso(), req.params.id);
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
  });

  app.post('/api/customers/:id/unarchive', (req, res) => {
    getCustomer(db, Number(req.params.id));
    db.prepare('UPDATE customers SET archived_at = NULL WHERE id = ?').run(req.params.id);
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
  });

  // ── Offers ───────────────────────────────────────────────────────────
  app.get('/api/offers', (req, res) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (rawStatus && !(STATUSES as readonly string[]).includes(rawStatus)) {
      fail([{ field: 'status', message: `status must be one of: ${STATUSES.join(', ')}` }]);
    }
    const { page, errors } = readPage(req.query);
    if (errors.length > 0) fail(errors);
    const { rows, total } = listOffersPage(
      db,
      {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: rawStatus as OfferStatus | undefined,
      },
      page,
      today(),
    );
    res.json({ offers: rows, total, ...page, today: today() });
  });

  app.get('/api/offers/export.csv', (req, res) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    const rows = listOffers(
      db,
      {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: (rawStatus && (STATUSES as readonly string[]).includes(rawStatus) ? rawStatus : undefined) as
          | OfferStatus
          | undefined,
      },
      today(),
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="offers.csv"');
    res.send(offersCsv(rows));
  });

  // The rates the seller's own country charges. Read per request: PS-11 may
  // replace the letterhead while the process runs (server/seller.ts).
  const sellerCountry = () => countryOfVatId(seller.vatId);
  const sellerRates = () => vatRatesFor(sellerCountry());
  app.get('/api/vat-rates', (_req, res) => {
    res.json({ rates: sellerRates(), standard: standardVatRate(sellerCountry()) });
  });

  app.post('/api/offers', (req, res) => {
    const offerId = createDraft(db, { ...validateOffer(body(req), sellerRates()), createdAt: stamp() }, actorOf(res, auth));
    res.status(201).json(offerDetail(db, offerId, detailCtx()));
  });

  // ── Quote a deal from the pipeline ───────────────────────────────────
  // The other half of the sales chain: MOD-10 knows what is being sold and to
  // whom, this module knows how to put a price on paper. It fetches the deal
  // as a neutral document transfer (shared/transfer.ts) and produces a DRAFT —
  // with a title, a customer, one line at the deal's value and this module's
  // own default VAT rate. Nothing is sent, nothing is numbered, and every
  // figure is editable, because a deal is an estimate and a quote is a promise.
  //
  // Idempotent on the deal: a retry returns the draft the first call produced,
  // with 200 instead of 201, so a double click cannot leave a customer holding
  // two quotes for one job.
  app.post('/api/offers/import-deal', async (req, res) => {
    const raw = body(req).deal_id;
    if ((typeof raw !== 'string' && typeof raw !== 'number') || String(raw).trim() === '') {
      fail([{ field: 'deal_id', message: 'deal_id is required' }]);
    }
    const dealId = String(raw).trim();

    let transfer: unknown;
    try {
      transfer = await platform.fetchDeal(dealId);
    } catch (err) {
      if (err instanceof DealFetchError) throw new DomainError(err.status === 404 ? 404 : 502, err.message);
      throw err;
    }
    if (transfer === null) {
      throw new DomainError(501, 'No deal source is configured — set CRM_URL to quote deals from MOD-10');
    }

    // The transfer already carries the PS-11 party id when MOD-10 resolved one,
    // so the import matches on identity rather than on a name spelled the same
    // way twice. Resolving here as well would need a local row that does not
    // exist yet — so the link is completed below, off the request path, exactly
    // as POST /api/customers does it.
    const result = importTransfer(db, transfer, {
      today: today(),
      createdAt: stamp(),
      actor: actorOf(res, auth),
      defaultVatRate: standardVatRate(sellerCountry()),
    });
    const customer = getCustomer(db, result.customerId);
    if (customer.party_id === null) {
      void platform
        .resolveParty({
          name: customer.name,
          contactPerson: customer.contact_person,
          email: customer.email,
          vatId: customer.vat_id,
          addressLines: addressToLines(customer.address),
          localId: customer.id,
        })
        .then((partyId) => {
          if (partyId !== null) {
            db.prepare('UPDATE customers SET party_id = ? WHERE id = ?').run(partyId, customer.id);
          }
        })
        .catch(() => {
          /* resolveParty logs its own failures; an unlinked customer is valid */
        });
    }

    if (!result.replayed) {
      void platform.audit({
        actor: actorOf(res, auth),
        action: 'offer.imported',
        resource: `offer:${result.offerId}`,
        metadata: { origin: (transfer as DocumentTransfer).origin.reference, source: 'mod-10-crm-lite' },
      });
    }
    res
      .status(result.replayed ? 200 : 201)
      .json({ ...offerDetail(db, result.offerId, detailCtx()), imported: !result.replayed });
  });

  app.get('/api/offers/:id', (req, res) => {
    res.json(offerDetail(db, Number(req.params.id), detailCtx()));
  });

  app.put('/api/offers/:id', (req, res) => {
    updateDraft(db, Number(req.params.id), validateOffer(body(req), sellerRates()));
    res.json(offerDetail(db, Number(req.params.id), detailCtx()));
  });

  app.delete('/api/offers/:id', (req, res) => {
    deleteDraft(db, Number(req.params.id), { at: stamp(), actor: actorOf(res, auth) });
    res.json({ ok: true });
  });

  app.post('/api/offers/:id/send', (req, res) => {
    finalizeOffer(db, Number(req.params.id), { sentDate: today(), at: stamp(), actor: actorOf(res, auth), sender: seller });
    const sent = offerDetail(db, Number(req.params.id), detailCtx());
    void platform.audit({ actor: actorOf(res, auth), action: 'offer.sent', resource: `offer:${req.params.id}` });
    void platform.notify({
      to: sent.recipient.email ?? '',
      subject: t('Your offer {number}', { number: sent.number }),
      body: t('Dear {customer},\n\nplease review and accept your offer {number}: {link}', { customer: sent.customer_name, number: sent.number, link: `${publicBaseUrl ?? ''}${sent.public_path ?? ''}` }),
    });
    res.json(sent);
  });

  app.post('/api/offers/:id/withdraw', (req, res) => {
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300);
    if (errors.length > 0) fail(errors);
    withdrawOffer(db, Number(req.params.id), reason, { today: today(), at: stamp(), actor: actorOf(res, auth) });
    res.json(offerDetail(db, Number(req.params.id), detailCtx()));
  });

  app.post('/api/offers/:id/accept', (req, res) => {
    const errors: FieldError[] = [];
    const note = optText(body(req).note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    decideOffer(db, Number(req.params.id), 'accepted', { actor: actorOf(res, auth), note, today: today(), at: stamp() });
    res.json(offerDetail(db, Number(req.params.id), detailCtx()));
  });

  app.post('/api/offers/:id/reject', (req, res) => {
    const errors: FieldError[] = [];
    const note = optText(body(req).note, 'note', errors, 300);
    if (errors.length > 0) fail(errors);
    decideOffer(db, Number(req.params.id), 'rejected', { actor: actorOf(res, auth), note, today: today(), at: stamp() });
    res.json(offerDetail(db, Number(req.params.id), detailCtx()));
  });

  app.post('/api/offers/:id/revise', (req, res) => {
    const newId = reviseOffer(db, Number(req.params.id), { at: stamp(), today: today(), actor: actorOf(res, auth) });
    res.status(201).json(offerDetail(db, newId, detailCtx()));
  });

  app.get('/api/offers/:id/pdf', async (req, res) => {
    const offer = offerDetail(db, Number(req.params.id), detailCtx());
    const pdf = renderOfferPdf(offer, senderOf<SellerConfig>(db, offer.id) ?? seller, await writerIn(languageOf(db, offer.id) ?? houseLanguage()));
    const filename = `${offer.number ?? `draft-${offer.id}`}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(pdf);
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
