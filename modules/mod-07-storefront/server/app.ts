import { businessDate } from './business-date.js';
import { fmtEur } from '../shared/money.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { requestError } from './request-errors.js';
import { pageOr422 } from './paging.js';
import type Database from 'better-sqlite3';
import { eraseBuyer } from './erase.js';
import { countryOfVatId, standardVatRate, vatRatesFor } from '../shared/vat.js';
import {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  type FieldError,
  type Buyer,
  type OrderStatus,
  type ShopConfig,
  type PaymentStatus,
} from '../shared/types.js';
import {
  checkCredentials,
  clearedCookie,
  createToken,
  openLedger,
  requireAuth,
  sessionCookie,
  type AuthConfig,
  usesDefaultCredentials,
} from './auth.js';
import { peerMay, type PeerTokens } from './peer-callers.js';
import { mountSubjectExport } from './subject-export.js';
import { subjectRules } from './subject-rows.js';
import { mountChangeLog } from './change-log.js';
import {
  cartCookie,
  CART_COOKIE,
  clearedCartCookie,
  orderToken,
  signCartId,
  verifyCartToken,
  verifyOrderToken,
} from './tokens.js';
import { parseCookies } from './auth.js';
import {
  addCartItem,
  cancelOrder,
  cartDetail,
  cartExists,
  checkout,
  createCart,
  DomainError,
  getCategory,
  getProduct,
  guestOrder,
  listOrders,
  listOrdersPage,
  markPaid,
  nowIso,
  orderDetail,
  removeCartItem,
  setCartItem,
  shopProduct,
  shopProducts,
  transitionOrder,
  undoPayment,
} from './store.js';
import { ordersCsv } from './csv.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import { likeTerm } from './store.js';
import { closeOpenPayments, orderPaymentsOf, reconcileOrder, refundOrderPayment, startOrderPayment, type StartedPayment } from './online-payments.js';
import { currentSettings, missingSettings, saveSettings } from './shop-settings.js';
import { handleWithdrawal, recordWithdrawal, withdrawalsPage } from './withdrawals.js';
import { sendDueMails } from './mails.js';
import { parseSummaryContext } from '../shared/summary.js';
import { moduleSummary } from './summary.js';
import { inboxHandler } from './inbox.js';
import { collectInbox } from './inbox-rules.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function requireText(
  raw: unknown,
  field: string,
  errors: FieldError[],
  maxLength: number,
): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '' || value.length > maxLength) {
    errors.push({ field, message: `${field} is required (max ${maxLength} characters)` });
  }
  return value;
}

function intIn(
  raw: unknown,
  field: string,
  errors: FieldError[],
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (typeof raw === 'boolean' || raw === '' || raw === null || raw === undefined ||
      !Number.isInteger(n) || n < min || n > max) {
    errors.push({ field, message: `${field} must be an integer between ${min} and ${max}` });
  }
  return n;
}

const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;

interface ProductInput {
  sku: string;
  name: string;
  description: string;
  unit_price_cents: number;
  vat_rate: number;
  stock: number;
  category_id: number;
  accent: string | null;
  archived: 0 | 1;
}

function validateProduct(input: Record<string, unknown>, rates: readonly number[]): ProductInput {
  const errors: FieldError[] = [];
  const sku = requireText(input.sku, 'sku', errors, 40);
  const name = requireText(input.name, 'name', errors, 160);
  let description = '';
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string' || input.description.length > 2000) {
      errors.push({ field: 'description', message: 'description must be a string (max 2000 characters)' });
    } else {
      description = input.description;
    }
  }
  const unit_price_cents = intIn(input.unit_price_cents, 'unit_price_cents', errors, 0, 100_000_000);
  const vat_rate = Number(input.vat_rate);
  if (!rates.includes(vat_rate)) {
    errors.push({ field: 'vat_rate', message: `vat_rate must be one of: ${rates.join(', ')}` });
  }
  const stock = intIn(input.stock ?? 0, 'stock', errors, 0, 1_000_000);
  const category_id = intIn(input.category_id, 'category_id', errors, 1, Number.MAX_SAFE_INTEGER);
  let accent: string | null = null;
  if (input.accent !== undefined && input.accent !== null && input.accent !== '') {
    if (typeof input.accent !== 'string' || !ACCENT_RE.test(input.accent)) {
      errors.push({ field: 'accent', message: 'accent must be a hex color like #7A9E8F' });
    } else {
      accent = input.accent;
    }
  }
  const archived = input.archived === true || input.archived === 1 ? 1 : 0;
  if (errors.length > 0) fail(errors);
  return { sku, name, description, unit_price_cents, vat_rate, stock, category_id, accent, archived };
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  auth: AuthConfig;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional PS-08 Payments integration; defaults to a no-op (standalone). */
  platform?: PlatformHooks;
  /** Where customers reach the shop; the payment page sends them back here. */
  publicBaseUrl?: string;
  /**
   * The modules that may ask this one for something (PEER_CALLERS, server/peer-callers.ts). When set, it is the
   * only credential that opens GET /api/summary — the shell's read of this
   * module. Unset means the endpoint is closed, which is the standalone
   * default. There is no handoff route here: this module's users are not
   * staff, so it is not embeddable.
   */
  serviceToken?: PeerTokens;
  /** Who is told of a new shop order, and sees open ones waiting (ORDER_NOTIFY_RECIPIENTS). */
  orderNotifyRecipients?: string[];
}

export function createApp({ db, hardening, auth, staticDir, platform = noopPlatform, publicBaseUrl = 'http://localhost:3007', serviceToken, orderNotifyRecipients = [] }: AppOptions): express.Express {
  const app = express();
  // Every admin session is a row too, so signing out can end it (auth.ts).
  const ledger = openLedger(db);

  // Transport hardening: security headers, a default-deny CORS policy and
  // per-IP rate limits. Mounted only when a config is passed — index.ts always
  // passes one, tests do not, so suites stay unthrottled and deterministic.
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  app.use(express.json({ limit: '256kb' }));

  /** Verified cart id from the signed cookie, or null. Tampering = no cart. */
  const cartIdOf = (req: Request): number | null => {
    const id = verifyCartToken(auth.secret, parseCookies(req.headers.cookie)[CART_COOKIE]);
    return id !== null && cartExists(db, id) ? id : null;
  };

  /** Existing cart, or a fresh one with its signed cookie set on the response. */
  const ensureCart = (req: Request, res: Response): number => {
    const existing = cartIdOf(req);
    if (existing !== null) return existing;
    const cartId = createCart(db);
    res.setHeader('Set-Cookie', cartCookie(signCartId(auth.secret, cartId), auth.secureCookie));
    return cartId;
  };

  // ── Public: health ───────────────────────────────────────────────────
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

  // ── Public: catalogue ────────────────────────────────────────────────
  app.get('/api/shop/categories', (_req, res) => {
    const categories = db
      .prepare(
        `SELECT c.id, c.name, c.position,
                (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.archived = 0)
                  AS product_count
         FROM categories c ORDER BY c.position, c.name`,
      )
      .all();
    res.json({ categories });
  });

  app.get('/api/shop/products', (req, res) => {
    let categoryId: number | undefined;
    if (typeof req.query.category === 'string' && req.query.category !== '') {
      if (!/^\d+$/.test(req.query.category)) {
        fail([{ field: 'category', message: 'category must be a category id' }]);
      }
      categoryId = Number(req.query.category);
    }
    res.json({
      products: shopProducts(db, {
        categoryId,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      }),
    });
  });

  app.get('/api/shop/products/:id', (req, res) => {
    res.json(shopProduct(db, Number(req.params.id)));
  });

  // ── Public: cart ─────────────────────────────────────────────────────
  app.get('/api/shop/cart', (req, res) => {
    res.json(cartDetail(db, cartIdOf(req)));
  });

  app.post('/api/shop/cart/items', (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const productId = intIn(input.product_id, 'product_id', errors, 1, Number.MAX_SAFE_INTEGER);
    const quantity = intIn(input.quantity ?? 1, 'quantity', errors, 1, 1_000_000);
    if (errors.length > 0) fail(errors);
    const cartId = ensureCart(req, res);
    addCartItem(db, cartId, productId, quantity);
    res.status(201).json(cartDetail(db, cartId));
  });

  app.put('/api/shop/cart/items/:productId', (req, res) => {
    const errors: FieldError[] = [];
    const quantity = intIn(body(req).quantity, 'quantity', errors, 0, 1_000_000);
    if (errors.length > 0) fail(errors);
    const cartId = cartIdOf(req);
    if (cartId === null) throw new DomainError(404, 'Cart line not found');
    setCartItem(db, cartId, Number(req.params.productId), quantity);
    res.json(cartDetail(db, cartId));
  });

  app.delete('/api/shop/cart/items/:productId', (req, res) => {
    const cartId = cartIdOf(req);
    if (cartId === null) throw new DomainError(404, 'Cart line not found');
    removeCartItem(db, cartId, Number(req.params.productId));
    res.json(cartDetail(db, cartId));
  });

  /** The guest's own status page — also where the payment page sends them back. */
  const orderUrl = (ref: string) => `${publicBaseUrl}/order/${encodeURIComponent(ref)}?token=${encodeURIComponent(orderToken(auth.secret, ref))}`;

  const mailContext = { platform, publicBaseUrl, orderUrl };
  // Not awaited: PS-03 being slow is no reason for a buyer to wait, and what
  // it did not take the next tick sends (server/mails.ts).
  const mailSoon = (): void => {
    void sendDueMails(db, mailContext).catch((err: unknown) => console.warn('[mod-07] sending the due mails failed:', err));
  };

  // ── Public: checkout ─────────────────────────────────────────────────
  app.post('/api/shop/checkout', async (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const customerName = requireText(input.name, 'name', errors, 160);
    const email = requireText(input.email, 'email', errors, 160);
    if (email !== '' && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
      errors.push({ field: 'email', message: 'email must look like an email address' });
    }
    const address = requireText(input.address, 'address', errors, 500);
    // A company gives other rights up than a person does, so who orders is
    // asked, never guessed from the form.
    const buyer = input.buyer as Buyer;
    if (currentSettings(db).settings.audience === 'business' && buyer !== 'business') {
      errors.push({ field: 'buyer', message: 'This shop sells to businesses only — confirm that you order as one' });
    } else if (buyer !== 'business' && buyer !== 'consumer') {
      errors.push({ field: 'buyer', message: 'buyer must be business or consumer' });
    }
    const company = buyer === 'business' ? requireText(input.company, 'company', errors, 160) : null;
    let vatId: string | null = null;
    if (buyer === 'business' && typeof input.vat_id === 'string' && input.vat_id.trim() !== '') {
      vatId = input.vat_id.replace(/[\s.-]/g, '').toUpperCase();
      if (!/^[A-Z]{2}[A-Z0-9+*]{2,13}$/.test(vatId)) errors.push({ field: 'vat_id', message: 'vat_id must start with a country code, like ATU12345678' });
    }
    if (input.payment !== undefined && input.payment !== 'online' && input.payment !== 'invoice') {
      errors.push({ field: 'payment', message: 'payment must be online or invoice' });
    }
    const expectedGrossCents = input.expected_gross_cents === undefined ? undefined : intIn(input.expected_gross_cents, 'expected_gross_cents', errors, 0, Number.MAX_SAFE_INTEGER);
    if (errors.length > 0) fail(errors);

    const cartId = cartIdOf(req);
    if (cartId === null) {
      fail([{ field: 'cart', message: 'The cart is empty' }]);
    }
    const { orderId, ref } = checkout(db, cartId, { customerName, email, address, buyer, company, vatId, expectedGrossCents });
    res.setHeader('Set-Cookie', clearedCartCookie());

    mailSoon();

    // The customer pays online through PS-08 when it is configured, unless they
    // chose to pay on invoice. A payments outage leaves the order
    // placed-but-unpaid — payable from its status page — and never fails the
    // checkout. What becomes of it is followed up by server/online-payments.ts.
    let payment: StartedPayment | null = null;
    if (input.payment !== 'invoice') {
      try {
        payment = await startOrderPayment(db, platform, orderId, orderUrl(ref));
      } catch (err) {
        console.warn('[mod-07] the online payment could not be started:', err);
      }
    }

    res.status(201).json({
      ref,
      token: orderToken(auth.secret, ref),
      payment,
      order: guestOrder(db, orderId),
    });
  });

  // ── Public: guest order lookup (signed token, no account) ────────────
  app.get('/api/shop/orders/:ref', async (req, res) => {
    const ref = req.params.ref;
    // Wrong/missing token → the same 404 as an unknown ref, so the
    // endpoint leaks nothing about which refs exist.
    if (!verifyOrderToken(auth.secret, ref, req.query.token)) {
      throw new DomainError(404, 'Order not found');
    }
    const order = db.prepare('SELECT id FROM orders WHERE ref = ?').get(ref) as
      | { id: number }
      | undefined;
    if (!order) throw new DomainError(404, 'Order not found');
    // A guest checking whether their payment went through sees PS-08's
    // latest answer, not the one from a minute ago.
    await reconcileOrder(db, platform, order.id);
    res.json(guestOrder(db, order.id));
  });

  // Paying later: after giving up on the payment page, or one that ran out.
  app.post('/api/shop/orders/:ref/pay', async (req, res) => {
    const ref = req.params.ref;
    if (!verifyOrderToken(auth.secret, ref, body(req).token)) throw new DomainError(404, 'Order not found');
    const order = db.prepare('SELECT id FROM orders WHERE ref = ?').get(ref) as { id: number } | undefined;
    if (!order) throw new DomainError(404, 'Order not found');
    if (!platform.onlinePayments) throw new DomainError(409, 'This shop takes no online payments');
    let payment: StartedPayment | null;
    try {
      payment = await startOrderPayment(db, platform, order.id, orderUrl(ref));
    } catch (err) {
      if (err instanceof DomainError) throw err;
      console.warn('[mod-07] the online payment could not be started:', err);
      throw new DomainError(502, 'The payment could not be started — nothing was charged. Please try again in a moment.');
    }
    res.json({ payment, order: guestOrder(db, order.id) });
  });

  // What the shop's pages need to know about this deployment.
  app.get('/api/shop/config', (_req, res) => {
    const config: ShopConfig = { online_payments: platform.onlinePayments, mail: platform.sendMail !== undefined, settings: currentSettings(db).settings };
    res.json(config);
  });

  // ── Public: withdrawal (server/withdrawals.ts) ───────────────────────
  app.post('/api/shop/withdrawals', (req, res) => {
    const w = recordWithdrawal(db, body(req));
    mailSoon();
    // The receipt. Not whether an order matched: that would tell a stranger.
    res.status(201).json({ received_at: w.received_at, name: w.name, email: w.email, order_ref: w.order_ref, scope: w.scope });
  });

  // ── Admin: login (public), then the session guard ────────────────────
  // What the admin sign-in screen may print, before anyone has signed in.
  app.get('/api/admin/auth-mode', (_req, res) => {
    res.json({ defaultCredentials: usesDefaultCredentials(auth) });
  });

  app.post('/api/admin/login', (req, res) => {
    const { username, password } = body(req);
    if (!checkCredentials(auth, username, password)) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    res.setHeader('Set-Cookie', sessionCookie(auth, createToken(auth, ledger)));
    res.json({ ok: true, username: auth.username });
  });

  // ── Machine-to-machine ───────────────────────────────────────────────
  // The shell summary, authenticated with the platform machine token and NOT a
  // user session: the caller is another service in the same stack. With no
  // token configured the endpoint is closed, which is the standalone default.
  //
  // Mounted ABOVE the session gate below, because the caller has no session —
  // that is the whole point of the machine token.
  //
  // There is no handoff here. This module's users are not staff, so a staff
  // shell has no principal to sign in as, and it is not embeddable
  // (docs/PLATFORM-READINESS.md, item C1).

  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: platform.audit });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

  // What waits for one person here — for a shell's badge and "Waiting for
  // you" page (server/inbox.ts, shared/summary.ts). The stack token only.
  app.get('/api/inbox', inboxHandler(serviceToken, 'storefront', (person, level) => collectInbox(db, person, level, orderNotifyRecipients)));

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
    if (!peerMay(serviceToken, req.headers['x-service-token'], 'read')) {
      res.status(401).json({ error: 'Service token required' });
      return;
    }
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>)));
  });

  app.use('/api/admin', requireAuth(auth, ledger, hardening?.corsOrigins ?? []));

  // Who an admin write names (rule 4). The shop has one staff login, so the
  // person is its username — the session proves nothing more specific.
  const actorOf = (): string => auth.username;
  mountChangeLog(app, { db, actorOf, base: '/api/admin' });
  // Fire-and-forget on purpose: the hook never throws, and the write it
  // describes is already committed whatever PS-07 answers.
  const audit = (action: string, resource: string, detail: { before?: unknown; after?: unknown; metadata?: Record<string, unknown> } = {}): void => {
    void platform.audit({ actor: actorOf(), action, resource, ...detail });
  };

  app.post('/api/admin/logout', (_req, res) => {
    // Revoked, not only cleared: a copy of this cookie is worth nothing afterwards.
    ledger.revoke(res.locals.sessionId as string);
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  // Sign the shop's admin out on every device — a phone left behind.
  app.post('/api/admin/sessions/sign-out-everywhere', (_req, res) => {
    const revoked = ledger.revokeSubject(auth.username);
    audit('sessions.revoked', `admin:${auth.username}`);
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ revoked });
  });

  app.get('/api/admin/me', (_req, res) => {
    res.json({ username: auth.username });
  });

  // ── Admin: categories ────────────────────────────────────────────────
  app.get('/api/admin/categories', (_req, res) => {
    const categories = db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
         FROM categories c ORDER BY c.position, c.name`,
      )
      .all();
    res.json({ categories });
  });

  const validateCategory = (input: Record<string, unknown>): { name: string; position: number } => {
    const errors: FieldError[] = [];
    const name = requireText(input.name, 'name', errors, 80);
    const position = intIn(input.position ?? 0, 'position', errors, 0, 1000);
    if (errors.length > 0) fail(errors);
    return { name, position };
  };

  app.post('/api/admin/categories', (req, res) => {
    const values = validateCategory(body(req));
    const exists = db.prepare('SELECT 1 FROM categories WHERE name = ?').get(values.name);
    if (exists) fail([{ field: 'name', message: 'A category with this name already exists' }]);
    const info = db
      .prepare('INSERT INTO categories (name, position, created_at) VALUES (?, ?, ?)')
      .run(values.name, values.position, nowIso());
    const created = db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid);
    audit('category.created', `category:${info.lastInsertRowid}`, { after: created });
    res.status(201).json(created);
  });

  app.put('/api/admin/categories/:id', (req, res) => {
    const category = getCategory(db, Number(req.params.id));
    const values = validateCategory(body(req));
    const clash = db
      .prepare('SELECT 1 FROM categories WHERE name = ? AND id != ?')
      .get(values.name, category.id);
    if (clash) fail([{ field: 'name', message: 'A category with this name already exists' }]);
    db.prepare('UPDATE categories SET name = ?, position = ? WHERE id = ?').run(
      values.name,
      values.position,
      category.id,
    );
    const updated = db.prepare('SELECT * FROM categories WHERE id = ?').get(category.id);
    audit('category.updated', `category:${category.id}`, { before: category, after: updated });
    res.json(updated);
  });

  app.delete('/api/admin/categories/:id', (req, res) => {
    const category = getCategory(db, Number(req.params.id));
    const used = db
      .prepare('SELECT COUNT(*) AS n FROM products WHERE category_id = ?')
      .get(category.id) as { n: number };
    if (used.n > 0) {
      throw new DomainError(409, `Category has ${used.n} product(s) and cannot be deleted`);
    }
    db.prepare('DELETE FROM categories WHERE id = ?').run(category.id);
    audit('category.deleted', `category:${category.id}`, { before: category });
    res.json({ ok: true });
  });

  // ── Admin: products ──────────────────────────────────────────────────
  // The rates the seller's own country charges, by the VAT id in the shop settings.
  const sellerCountry = () => countryOfVatId(currentSettings(db).settings.seller_vat_id);
  app.get('/api/admin/vat-rates', (_req, res) => {
    res.json({ rates: vatRatesFor(sellerCountry()), standard: standardVatRate(sellerCountry()) });
  });

  app.get('/api/admin/products', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (search) {
      clauses.push('(p.name LIKE ? ESCAPE \'\\\' OR p.sku LIKE ? ESCAPE \'\\\')');
      params.push(likeTerm(search), likeTerm(search));
    }
    if (typeof req.query.category === 'string' && /^\d+$/.test(req.query.category)) {
      clauses.push('p.category_id = ?');
      params.push(Number(req.query.category));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM products p ${where}`).get(...params) as { total: number };
    const products = db
      .prepare(
        `SELECT p.*, c.name AS category_name,
                (SELECT COUNT(*) FROM order_lines l WHERE l.product_id = p.id) AS order_line_count
         FROM products p JOIN categories c ON c.id = p.category_id
         ${where}
         ORDER BY p.sku, p.id LIMIT ? OFFSET ?`,
      )
      .all(...params, page.limit, page.offset);
    res.json({ products, total, ...page });
  });

  app.post('/api/admin/products', (req, res) => {
    const values = validateProduct(body(req), vatRatesFor(sellerCountry()));
    getCategory(db, values.category_id);
    const clash = db.prepare('SELECT 1 FROM products WHERE sku = ?').get(values.sku);
    if (clash) fail([{ field: 'sku', message: 'A product with this SKU already exists' }]);
    const info = db
      .prepare(
        `INSERT INTO products (sku, name, description, unit_price_cents, vat_rate, stock, category_id, accent, archived, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        values.sku,
        values.name,
        values.description,
        values.unit_price_cents,
        values.vat_rate,
        values.stock,
        values.category_id,
        values.accent,
        values.archived,
        nowIso(),
      );
    const created = db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
    audit('product.created', `product:${info.lastInsertRowid}`, { after: created });
    res.status(201).json(created);
  });

  app.get('/api/admin/products/:id', (req, res) => {
    res.json(getProduct(db, Number(req.params.id)));
  });

  app.put('/api/admin/products/:id', (req, res) => {
    const product = getProduct(db, Number(req.params.id));
    // A product may keep the rate it has: a VAT id entered later must not
    // block archiving it or correcting its text.
    const input = body(req);
    const values = validateProduct({ ...input, stock: input.stock ?? product.stock }, [...vatRatesFor(sellerCountry()), product.vat_rate]);
    // Orders take from the stock while somebody edits the text. The figure they
    // read is not written back; it changes by orders and by a delta only.
    if (values.stock !== product.stock) {
      throw new DomainError(409, `Stock is ${product.stock} now — change it with the stock adjustment, not with the product`);
    }
    getCategory(db, values.category_id);
    const clash = db
      .prepare('SELECT 1 FROM products WHERE sku = ? AND id != ?')
      .get(values.sku, product.id);
    if (clash) fail([{ field: 'sku', message: 'A product with this SKU already exists' }]);
    db.prepare(
      `UPDATE products SET sku = ?, name = ?, description = ?, unit_price_cents = ?, vat_rate = ?,
       category_id = ?, accent = ?, archived = ? WHERE id = ?`,
    ).run(
      values.sku,
      values.name,
      values.description,
      values.unit_price_cents,
      values.vat_rate,
      values.category_id,
      values.accent,
      values.archived,
      product.id,
    );
    const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(product.id);
    audit('product.updated', `product:${product.id}`, { before: product, after: updated });
    res.json(updated);
  });

  /** Relative stock adjustment: {delta: +5 / -3}. Never below zero (422). */
  app.post('/api/admin/products/:id/stock', (req, res) => {
    const product = getProduct(db, Number(req.params.id));
    const errors: FieldError[] = [];
    const delta = intIn(body(req).delta, 'delta', errors, -1_000_000, 1_000_000);
    if (errors.length > 0) fail(errors);
    if (product.stock + delta < 0) {
      fail([
        {
          field: 'delta',
          message: `Stock cannot go negative (current ${product.stock}, delta ${delta})`,
        },
      ]);
    }
    db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(delta, product.id);
    audit('product.stock_adjusted', `product:${product.id}`, { metadata: { delta, before: product.stock, after: product.stock + delta } });
    res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(product.id));
  });

  app.delete('/api/admin/products/:id', (req, res) => {
    const product = getProduct(db, Number(req.params.id));
    const used = db
      .prepare('SELECT COUNT(*) AS n FROM order_lines WHERE product_id = ?')
      .get(product.id) as { n: number };
    if (used.n > 0) {
      throw new DomainError(
        409,
        `Product appears on ${used.n} order line(s) and cannot be deleted — archive it instead`,
      );
    }
    db.prepare('DELETE FROM products WHERE id = ?').run(product.id);
    audit('product.deleted', `product:${product.id}`, { before: product });
    res.json({ ok: true });
  });

  // ── Admin: orders ────────────────────────────────────────────────────
  const orderListOptions = (req: Request) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (rawStatus && !(ORDER_STATUSES as readonly string[]).includes(rawStatus)) {
      fail([{ field: 'status', message: `status must be one of: ${ORDER_STATUSES.join(', ')}` }]);
    }
    const rawPayment = typeof req.query.payment === 'string' ? req.query.payment : undefined;
    if (rawPayment && !(PAYMENT_STATUSES as readonly string[]).includes(rawPayment)) {
      fail([{ field: 'payment', message: `payment must be one of: ${PAYMENT_STATUSES.join(', ')}` }]);
    }
    return {
      status: rawStatus as OrderStatus | undefined,
      payment: rawPayment as PaymentStatus | undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
    };
  };

  app.get('/api/admin/orders', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...listOrdersPage(db, orderListOptions(req), page), ...page });
  });

  app.get('/api/admin/orders/export.csv', (req, res) => {
    const csv = ordersCsv(listOrders(db, orderListOptions(req)));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="orders.csv"');
    res.send(csv);
  });

  app.get('/api/admin/orders/:id', async (req, res) => {
    const order = orderDetail(db, Number(req.params.id)); // 404 first
    await reconcileOrder(db, platform, order.id);
    res.json(orderDetail(db, order.id));
  });

  app.get('/api/admin/orders/:id/payments', async (req, res) => {
    const order = orderDetail(db, Number(req.params.id));
    await reconcileOrder(db, platform, order.id);
    res.json({ payments: orderPaymentsOf(db, order.id) });
  });

  app.post('/api/admin/orders/:id/status', (req, res) => {
    const raw = body(req).status;
    if (typeof raw !== 'string' || !(ORDER_STATUSES as readonly string[]).includes(raw)) {
      fail([{ field: 'status', message: `status must be one of: ${ORDER_STATUSES.join(', ')}` }]);
    }
    if (raw === 'cancelled') {
      fail([{ field: 'status', message: 'Use POST …/cancel to cancel an order' }]);
    }
    transitionOrder(db, Number(req.params.id), raw as OrderStatus, actorOf());
    const order = orderDetail(db, Number(req.params.id));
    audit(`order.${raw}`, `order:${order.ref}`, { metadata: { status: raw } });
    res.json(order);
  });

  app.post('/api/admin/orders/:id/cancel', async (req, res) => {
    await closeOpenPayments(db, platform, orderDetail(db, Number(req.params.id)).id);
    cancelOrder(db, Number(req.params.id), actorOf());
    const order = orderDetail(db, Number(req.params.id));
    audit('order.cancelled', `order:${order.ref}`, { metadata: { stock_restored: true } });
    res.json(order);
  });

  app.post('/api/admin/orders/:id/mark-paid', async (req, res) => {
    await closeOpenPayments(db, platform, orderDetail(db, Number(req.params.id)).id);
    markPaid(db, Number(req.params.id), actorOf());
    const order = orderDetail(db, Number(req.params.id));
    audit('order.marked_paid', `order:${order.ref}`, { metadata: { gross_cents: order.gross_cents } });
    res.json(order);
  });

  // Give the payment back, or take back a mark that was a mistake. Online
  // payments go back through PS-08; for the rest somebody has sent the money
  // and says when, and under which reference.
  app.post('/api/admin/orders/:id/refund', async (req, res) => {
    const b = body(req);
    const { id, ref } = orderDetail(db, Number(req.params.id));
    const kind = b.kind ?? 'refund';
    if (kind !== 'refund' && kind !== 'correction') fail([{ field: 'kind', message: 'kind must be refund or correction' }]);
    const errors: FieldError[] = [];
    const amount = b.amount_cents === undefined ? undefined : intIn(b.amount_cents, 'amount_cents', errors, 1, Number.MAX_SAFE_INTEGER);
    const seen = b.expected_refunded_cents === undefined ? undefined : intIn(b.expected_refunded_cents, 'expected_refunded_cents', errors, 0, Number.MAX_SAFE_INTEGER);
    if (errors.length > 0) fail(errors);
    await reconcileOrder(db, platform, id);
    const { gross_cents, refunded_cents } = orderDetail(db, id);
    // A refund whose answer got lost is on record by now; the person who
    // repeats it has not seen that, and would send the money twice.
    if (seen !== undefined && seen !== refunded_cents) {
      throw new DomainError(409, `${fmtEur(refunded_cents)} of order ${ref} went back in the meantime — look again before you refund more`);
    }
    const online = orderPaymentsOf(db, id).find((p) => p.booked);
    let done = true;
    if (online) {
      if (kind === 'correction') throw new DomainError(409, `Order ${ref} was paid online (${online.public_id}) — that money arrived; refund it instead`);
      done = await refundOrderPayment(db, platform, id, online.public_id, actorOf(), amount);
    } else {
      undoPayment(db, id, {
        kind,
        date: b.date === undefined ? businessDate() : String(b.date),
        reference: typeof b.reference === 'string' ? b.reference : '',
        actor: actorOf(),
        amount,
      });
    }
    audit(kind === 'refund' ? (done ? 'order.refunded' : 'order.refund_requested') : 'order.payment_corrected', `order:${ref}`, {
      metadata: { gross_cents, amount_cents: amount ?? gross_cents - refunded_cents, ...(online ? { payment: online.public_id } : { reference: b.reference }) },
    });
    // 202: PS-08 has asked for it and does not know the outcome yet.
    res.status(done ? 200 : 202).json(orderDetail(db, id));
  });

  // Money that arrived for an order that no longer took it (`problem`).
  app.post('/api/admin/orders/:id/payments/:publicId/refund', async (req, res) => {
    const { id, ref } = orderDetail(db, Number(req.params.id));
    const done = await refundOrderPayment(db, platform, id, req.params.publicId, actorOf());
    audit(done ? 'order.refunded' : 'order.refund_requested', `order:${ref}`, { metadata: { payment: req.params.publicId } });
    res.status(done ? 200 : 202).json({ payments: orderPaymentsOf(db, id) });
  });

  // ── Admin: withdrawals and shop settings ─────────────────────────────
  app.get('/api/admin/withdrawals', (req, res) => {
    const page = pageOr422(req, res);
    if (!page) return;
    res.json({ ...withdrawalsPage(db, page), ...page });
  });

  app.post('/api/admin/withdrawals/:id/handled', (req, res) => {
    const w = handleWithdrawal(db, Number(req.params.id), actorOf());
    audit('withdrawal.handled', `withdrawal:${w.id}`, { metadata: { order_ref: w.order_ref } });
    res.json(w);
  });

  // GDPR Art. 17: one buyer, by email address. The answer is what the shop may
  // tell them — what went, and what the law keeps until when.
  app.post('/api/admin/erasures', (req, res) => {
    const input = body(req);
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    if (!subject.includes('@') || subject.length > 160) fail([{ field: 'subject', message: 'subject is the email address the person ordered with' }]);
    const report = eraseBuyer(db, subject, { today: businessDate(), country: sellerCountry(), dryRun: input.dry_run === true });
    // Which rows, never whom: the trail must not keep what was just erased.
    if (input.dry_run !== true) audit('customer.erased', 'shop:customer', { metadata: { erased: report.erased, kept: report.kept.length } });
    res.json(report);
  });

  const settingsView = () => {
    const stored = currentSettings(db);
    return { ...stored, missing: missingSettings(stored.settings), mail: platform.sendMail !== undefined };
  };

  app.get('/api/admin/settings', (_req, res) => {
    res.json(settingsView());
  });

  app.put('/api/admin/settings', (req, res) => {
    const before = currentSettings(db).settings;
    const after = saveSettings(db, body(req), actorOf()).settings;
    // The texts themselves stay in shop_settings; the trail says which changed.
    const changed = (Object.keys(after) as (keyof typeof after)[]).filter((field) => after[field] !== before[field]);
    audit('settings.updated', 'shop:settings', { metadata: { changed, audience: after.audience } });
    res.json(settingsView());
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
      res
        .status(err.status)
        .json({ error: err.message, details: err.details, ...(err.items ? { items: err.items } : {}) });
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
