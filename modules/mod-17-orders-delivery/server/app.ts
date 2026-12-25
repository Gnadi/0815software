import express, { type NextFunction, type Request, type Response } from 'express';
import { translatorFor } from '../shared/locales/index.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { isCalendarDay, requestError, rowsOf } from './request-errors.js';
import type Database from 'better-sqlite3';
import { ORDER_STATUSES, type FieldError, type OrderStatus } from '../shared/types.js';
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
import { readPage } from './paging.js';
import { moduleSummary } from './summary.js';
import { noopPlatform, OfferFetchError, type PlatformHooks } from './platform.js';
import type { PlatformSeller } from './seller.js';
import { eraseCustomer } from './erase.js';
import { countryOfVatId, standardVatRate, vatRatesFor } from '../shared/vat.js';
import { effectiveSeller, readSettings, settingsStamp, validateSettings, writeSettings } from './settings.js';
import { bookStock, releaseForOrder, reserveForOrder, settleCancelledDelivery, settleReservation } from './stock.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import {
  cancelOrder,
  cancelDeliveryNote,
  createDeliveryNote,
  deliveryOfRequest,
  createOrder,
  DomainError,
  getDeliveryNote,
  listOrdersPage,
  markInvoiced,
  withdrawInvoice,
  getOrderStored,
  languageOf,
  orderDetail,
  setLineSku,
  todayIso,
  type OrderInput,
  type OrderLineInput,
} from './orders.js';
import { importOffer } from './transfer-import.js';
import { deliveryTransfer } from './transfer-export.js';
import { renderDeliveryNotePdf, renderOrderPdf } from './pdf.js';
import type { SellerConfig } from './config.js';
import { inboxHandler } from './inbox.js';
import { collectInbox } from './inbox-rules.js';
import { MODULE_SLUG as INBOX_MODULE } from './access.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function idParam(req: Request, what = 'Order'): number {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, `${what} not found`);
  return n;
}

function optText(raw: unknown, field: string, errors: FieldError[], max: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > max) {
    errors.push({ field, message: `${field} must be text of at most ${max} characters` });
    return null;
  }
  return raw.trim() === '' ? null : raw.trim();
}

function optDate(raw: unknown, field: string, errors: FieldError[]): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!isCalendarDay(raw)) {
    errors.push({ field, message: `${field} must be a date in YYYY-MM-DD format` });
    return null;
  }
  return raw;
}

/** Up to three decimals: quantities are compared in thousandths (shared/money.ts). */
function quantity(raw: unknown, field: string, errors: FieldError[]): number {
  const q = Number(raw);
  if (typeof raw === 'boolean' || raw === '' || raw === null || !Number.isFinite(q) || q <= 0 || q > 1_000_000 || Math.round(q * 1000) !== q * 1000) {
    errors.push({ field, message: 'Quantity must be a number greater than zero, with at most three decimals' });
  }
  return q;
}

/** An order entered by hand: the customer as they ordered, and the lines. */
function validateOrder(input: Record<string, unknown>, today: string, rates: readonly number[]): OrderInput {
  const errors: FieldError[] = [];
  const c = (typeof input.customer === 'object' && input.customer !== null ? input.customer : {}) as Record<string, unknown>;
  const name = typeof c.name === 'string' ? c.name.trim() : '';
  if (name === '' || name.length > 200) errors.push({ field: 'customer.name', message: 'The customer name is required (max 200 characters)' });
  const address = optText(c.address, 'customer.address', errors, 500);
  const customer = {
    name,
    contactPerson: optText(c.contact_person, 'customer.contact_person', errors, 200),
    email: optText(c.email, 'customer.email', errors, 200),
    vatId: optText(c.vat_id, 'customer.vat_id', errors, 30),
    addressLines: address ? address.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '') : [],
  };
  const orderDate = optDate(input.order_date, 'order_date', errors) ?? today;
  if (orderDate > today) errors.push({ field: 'order_date', message: 'An order is confirmed when it is placed — not in the future' });
  const customerReference = optText(input.customer_reference, 'customer_reference', errors, 100);
  const note = optText(input.note, 'note', errors, 1000);
  const raw = rowsOf(input.lines);
  if (raw.length === 0) errors.push({ field: 'lines', message: 'An order has at least one line' });
  const lines: OrderLineInput[] = raw.map((line, i) => {
    const description = typeof line.description === 'string' ? line.description.trim() : '';
    if (description === '' || description.length > 200) errors.push({ field: `lines[${i}].description`, message: 'Description is required (max 200 characters)' });
    const q = quantity(line.quantity, `lines[${i}].quantity`, errors);
    const price = Number(line.unit_price_cents);
    if (!Number.isInteger(price) || price < 0 || price > 100_000_000) errors.push({ field: `lines[${i}].unit_price_cents`, message: 'Unit price must be a non-negative integer amount in cents' });
    const discount = line.discount_percent === undefined || line.discount_percent === null || line.discount_percent === '' ? 0 : Number(line.discount_percent);
    if (!Number.isFinite(discount) || discount < 0 || discount > 100) errors.push({ field: `lines[${i}].discount_percent`, message: 'Discount must be between 0 and 100 %' });
    const vat = Number(line.vat_rate);
    if (!rates.includes(vat)) errors.push({ field: `lines[${i}].vat_rate`, message: `VAT rate must be one of: ${rates.join(', ')}` });
    const sku = optText(line.sku, `lines[${i}].sku`, errors, 60);
    return { description, quantity: q, unitPriceCents: price, discountPercent: discount, vatRate: vat, sku };
  });
  if (errors.length > 0) fail(errors);
  return { orderDate, customer, customerReference, note, lines };
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  auth: AuthConfig;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional PS-07 Audit and MOD-13 Offers integration; defaults to standalone. */
  platform?: PlatformHooks;
  /** The letterhead from the environment; Settings override it field by field. */
  seller?: SellerConfig;
  /** PS-11's `self` party, kept current by index.ts; omitted standalone. */
  platformSeller?: PlatformSeller;
  /** Injectable "today", so tests can pin dates. */
  today?: () => string;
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

const DEFAULT_SELLER: SellerConfig = { name: '0815software GmbH', addressLines: ['Beispielgasse 8/15', '1010 Wien', 'Austria'], vatId: 'ATU00000000' };

// AI assistants over MCP (server/mcp.ts); the tools are this module's own.
import { mountMcp } from './mcp.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';
import { accessPolicy as mcpPolicy } from './access.js';
import { COOKIE_NAME as MCP_COOKIE } from './auth.js';

export function createApp({ db, hardening, auth, staticDir, platform = noopPlatform, seller = DEFAULT_SELLER, platformSeller, today = todayIso, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [], mcpAllowed = true }: AppOptions): express.Express {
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

  // Hand a delivery to whatever bills it, as the neutral transfer
  // (shared/transfer.ts, kind `delivery`) — no MOD-17 ids or internals.
  app.get('/api/delivery-notes/:number/transfer', (req, res) => {
    requireServiceToken(req, 'transfer');
    res.json(deliveryTransfer(db, req.params.number));
  });

  // The billing module says it took the delivery over. Idempotent: the
  // first reference is kept, a retry changes nothing.
  const billingMessage = (req: Request): { reference: string; who: string } => {
    const { reference, actor } = body(req);
    if (typeof reference !== 'string' || reference.trim() === '' || reference.length > 200) {
      fail([{ field: 'reference', message: 'reference is required — what the billing module made of it' }]);
    }
    // The person who did it, as the billing module names them; never "service".
    return { reference: (reference as string).trim(), who: typeof actor === 'string' && actor.trim() !== '' ? actor.trim() : 'billing' };
  };
  app.post('/api/delivery-notes/:number/invoiced', (req, res) => {
    requireServiceToken(req, 'transfer');
    const { reference, who } = billingMessage(req);
    res.json(markInvoiced(db, req.params.number, reference, who));
  });
  // … and that this invoice is gone again: the delivery is to be billed anew.
  app.post('/api/delivery-notes/:number/invoice-withdrawn', (req, res) => {
    requireServiceToken(req, 'transfer');
    const { reference, who } = billingMessage(req);
    res.json(withdrawInvoice(db, req.params.number, reference, who));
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
    res.json({ username: actorOf(res, auth), access: accessOf(res) });
  });

  // ── Orders ───────────────────────────────────────────────────────────
  // Nothing here checks a level: `requireAuth` above already held the request
  // against server/access.ts. A route only reads `actorOf` to say who did it.
  app.get('/api/orders', (req, res) => {
    const status = typeof req.query.status === 'string' && (ORDER_STATUSES as readonly string[]).includes(req.query.status)
      ? (req.query.status as OrderStatus)
      : undefined;
    const { page, errors } = readPage(req.query);
    if (errors.length > 0) fail(errors);
    const { rows, total } = listOrdersPage(db, { status, search: typeof req.query.search === 'string' ? req.query.search : undefined }, page);
    res.json({ orders: rows, total, ...page });
  });

  // The rates the seller's own country charges. Read per request: the letterhead
  // may come from Settings or PS-11 and change while the process runs.
  const sellerCountry = () => countryOfVatId(effectiveSeller(db, seller, platformSeller?.current ?? null).seller.vatId);
  app.get('/api/vat-rates', (_req, res) => {
    res.json({ rates: vatRatesFor(sellerCountry()), standard: standardVatRate(sellerCountry()) });
  });

  app.post('/api/orders', async (req, res) => {
    const actor = actorOf(res, auth);
    const id = createOrder(db, validateOrder(body(req), today(), vatRatesFor(sellerCountry())), actor);
    // The order stands whatever MOD-03 answers; the reservation's outcome is on it.
    await reserveForOrder(db, platform, id, actor);
    const order = orderDetail(db, id);
    void platform.audit({ actor, action: 'order.confirmed', resource: `order:${order.number}`, after: order.totals });
    res.status(201).json(order);
  });

  // Confirm an accepted MOD-13 offer as an order. Idempotent on the offer.
  app.post('/api/orders/import-offer', async (req, res) => {
    const number = body(req).offer_number;
    if (typeof number !== 'string' || number.trim() === '') fail([{ field: 'offer_number', message: 'offer_number is required' }]);
    let transfer: unknown;
    try {
      transfer = await platform.fetchOffer((number as string).trim());
    } catch (err) {
      if (err instanceof OfferFetchError) throw new DomainError(err.status === 404 ? 404 : err.status === 409 ? 409 : 502, err.message);
      throw err;
    }
    if (transfer === null) throw new DomainError(501, 'No offer source is configured — set OFFERS_URL to confirm offers from MOD-13');
    const actor = actorOf(res, auth);
    const result = importOffer(db, transfer, actor, today());
    if (!result.replayed) await reserveForOrder(db, platform, result.orderId, actor);
    const order = orderDetail(db, result.orderId);
    // Said on a repeat too: importing again is how a lost message is made good.
    void platform.offerOrdered?.({ offerNumber: (number as string).trim(), orderNumber: order.number, actor: order.created_by });
    if (!result.replayed) {
      void platform.audit({ actor, action: 'order.confirmed', resource: `order:${order.number}`, metadata: { from: order.source_reference } });
    }
    res.status(result.replayed ? 200 : 201).json({ ...order, imported: !result.replayed });
  });

  // GDPR Art. 17: one customer, by email address, contact person or name. The
  // answer is what the office may tell them — what went, what the law keeps.
  app.post('/api/erasures', (req, res) => {
    const input = body(req);
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    if (subject === '' || subject.length > 200) fail([{ field: 'subject', message: 'subject is an email address or a name as it stands on the orders' }]);
    const report = eraseCustomer(db, subject, { today: today(), country: sellerCountry(), dryRun: input.dry_run === true });
    // Which rows, never whom: the trail must not keep what was just erased.
    if (input.dry_run !== true) {
      void platform.audit({ actor: actorOf(res, auth), action: 'customer.erased', resource: 'orders:customer', metadata: { erased: report.erased, kept: report.kept.length } });
    }
    res.json(report);
  });

  app.get('/api/orders/:id', (req, res) => {
    res.json(orderDetail(db, idParam(req)));
  });

  app.get('/api/orders/:id/pdf', async (req, res) => {
    const order = orderDetail(db, idParam(req));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${order.number}.pdf"`);
    res.send(renderOrderPdf(order, effectiveSeller(db, seller, platformSeller?.current ?? null).seller, await translatorFor(languageOf(db, 'orders', order.id))));
  });

  app.post('/api/orders/:id/cancel', async (req, res) => {
    const id = idParam(req);
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300);
    if (!reason) errors.push({ field: 'reason', message: 'A cancellation names its reason' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    cancelOrder(db, id, reason!, actor);
    await releaseForOrder(db, platform, id, actor);
    const order = orderDetail(db, id);
    void platform.audit({ actor, action: 'order.cancelled', resource: `order:${order.number}`, metadata: { reason } });
    res.json(order);
  });

  // ── Delivery notes ───────────────────────────────────────────────────
  app.post('/api/orders/:id/delivery-notes', async (req, res) => {
    const id = idParam(req);
    const input = body(req);
    const errors: FieldError[] = [];
    const deliveredOn = optDate(input.delivered_on, 'delivered_on', errors);
    const note = optText(input.note, 'note', errors, 500);
    const requestKey = optText(input.request_key, 'request_key', errors, 80);
    const raw = rowsOf(input.lines);
    const lines = raw.map((line, i) => {
      const orderLineId = Number(line.order_line_id);
      if (!Number.isInteger(orderLineId) || orderLineId <= 0) errors.push({ field: `lines[${i}].order_line_id`, message: 'order_line_id must be a line of this order' });
      return { orderLineId, quantity: quantity(line.quantity, `lines[${i}].quantity`, errors) };
    });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    const delivered = { deliveredOn, note, lines, requestKey };
    const before = deliveryOfRequest(db, id, delivered);
    if (before) {
      res.json(before);
      return;
    }
    const delivery = createDeliveryNote(db, id, delivered, actor, today());
    void platform.audit({ actor, action: 'order.delivered', resource: `order:${delivery.order_number}`, metadata: { delivery_note: delivery.number } });
    // The delivery note stands whatever MOD-03 answers; the outcome is on it.
    const booked = await bookStock(db, platform, delivery.id, actor);
    await settleReservation(db, platform, id, actor);
    res.status(201).json(booked);
  });

  // Written wrongly: taken back, with its goods. The order is open for them again.
  app.post('/api/delivery-notes/:id/cancel', async (req, res) => {
    const id = idParam(req, 'Delivery note');
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300);
    if (!reason) errors.push({ field: 'reason', message: 'A cancellation names its reason' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    const note = cancelDeliveryNote(db, id, reason!, actor);
    void platform.audit({ actor, action: 'order.delivery_cancelled', resource: `order:${note.order_number}`, metadata: { delivery_note: note.number, reason } });
    await settleCancelledDelivery(db, platform, id, actor);
    res.json(getDeliveryNote(db, id));
  });

  // Book (again) what failed or was not booked yet — e.g. after stock arrived
  // in MOD-03 or an article number was added.
  app.post('/api/delivery-notes/:id/book-stock', async (req, res) => {
    const id = idParam(req, 'Delivery note');
    getDeliveryNote(db, id);
    if (!platform.inventoryConfigured) throw new DomainError(501, 'No inventory is configured — set INVENTORY_URL to book stock in MOD-03');
    const booked = await bookStock(db, platform, id, actorOf(res, auth), { force: true });
    await settleReservation(db, platform, booked.order_id, actorOf(res, auth));
    res.json(booked);
  });

  // The article number of an order line, for the stock it issues.
  // Reserve (again) — after stock arrived, or with automatic reserving off.
  // On a cancelled order: give the stock back (again), when MOD-03 was down.
  app.post('/api/orders/:id/reserve-stock', async (req, res) => {
    const id = idParam(req);
    getOrderStored(db, id);
    if (!platform.inventoryConfigured) throw new DomainError(501, 'No inventory is configured — set INVENTORY_URL to reserve stock in MOD-03');
    await reserveForOrder(db, platform, id, actorOf(res, auth), { force: true });
    res.json(orderDetail(db, id));
  });

  app.put('/api/orders/:id/lines/:lineId/sku', async (req, res) => {
    const id = idParam(req);
    const errors: FieldError[] = [];
    const sku = optText(body(req).sku, 'sku', errors, 60);
    if (errors.length > 0) fail(errors);
    setLineSku(db, id, Number(req.params.lineId), sku, actorOf(res, auth));
    await reserveForOrder(db, platform, id, actorOf(res, auth));
    res.json(orderDetail(db, id));
  });

  // ── Settings (server/settings.ts) ────────────────────────────────────
  // Anyone may read them; changing them is the admin's (server/access.ts).
  const settingsResponse = async () => {
    const { seller: effective, source } = effectiveSeller(db, seller, platformSeller?.current ?? null);
    let warehouses: { code: string; name: string }[] | null = null;
    let error: string | null = null;
    if (platform.inventoryConfigured) {
      try {
        warehouses = await platform.inventoryWarehouses();
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      settings: readSettings(db),
      seller: { name: effective.name, address_lines: effective.addressLines, vat_id: effective.vatId },
      seller_source: source,
      inventory: { configured: platform.inventoryConfigured, warehouses, error },
      ...settingsStamp(db),
    };
  };

  app.get('/api/settings', async (_req, res) => {
    res.json(await settingsResponse());
  });

  app.put('/api/settings', async (req, res) => {
    const next = validateSettings(body(req));
    // A warehouse MOD-03 does not have would fail every booking; refuse it
    // now. When MOD-03 cannot be asked, saying so beats saving blind.
    if (next.stock_warehouse !== null && platform.inventoryConfigured) {
      let codes: string[];
      try {
        codes = (await platform.inventoryWarehouses()).map((w) => w.code);
      } catch (err) {
        throw new DomainError(502, `The warehouse cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!codes.includes(next.stock_warehouse)) {
        fail([{ field: 'stock_warehouse', message: `MOD-03 has no warehouse ${next.stock_warehouse} — one of: ${codes.join(', ')}` }]);
      }
    }
    const actor = actorOf(res, auth);
    const changed = writeSettings(db, next, actor);
    if (changed.length > 0) void platform.audit({ actor, action: 'settings.changed', resource: 'settings', metadata: { fields: changed } });
    res.json(await settingsResponse());
  });

  app.get('/api/delivery-notes/:id/pdf', async (req, res) => {
    const note = getDeliveryNote(db, idParam(req, 'Delivery note'));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${note.number}.pdf"`);
    res.send(renderDeliveryNotePdf(note, orderDetail(db, note.order_id), effectiveSeller(db, seller, platformSeller?.current ?? null).seller, await translatorFor(languageOf(db, 'delivery_notes', note.id))));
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
