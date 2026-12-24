import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { requestError } from './request-errors.js';
import { peerMay, type PeerTokens } from './peer-callers.js';
import { mountSubjectExport } from './subject-export.js';
import { subjectRules } from './subject-rows.js';
import type Database from 'better-sqlite3';
import { isOrderStatus, type CustomerProfile } from '../shared/types.js';
import {
  clearedCookie,
  COOKIE_NAME,
  createToken,
  openLedger,
  dummyPasswordHash,
  hashPassword,
  parseCookies,
  sessionCookie,
  verifyPassword,
  verifyToken,
  crossSiteWrite,
  type SessionConfig,
} from './auth.js';
import { noopPlatform, type PlatformHooks } from './platform.js';
import { parseSummaryContext } from '../shared/summary.js';
import { moduleSummary } from './summary.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

interface CustomerRow {
  id: number;
  email: string;
  name: string;
  company: string;
  password_hash: string;
  token_version: number;
  created_at: string;
}

const MIN_PASSWORD_LENGTH = 8;

/** Columns of an order summary; subselects add the per-order counts. */
const ORDER_SUMMARY = `
  o.id, o.order_no, o.status, o.currency, o.total_cents, o.placed_at,
  (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS item_count,
  (SELECT COUNT(*) FROM documents d WHERE d.order_id = o.id) AS document_count`;

const DOCUMENT_META = `
  d.id, d.order_id, o.order_no, d.doc_type, d.title, d.filename, d.size_bytes, d.created_at`;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function profileOf(customer: CustomerRow): CustomerProfile {
  const { id, email, name, company, created_at } = customer;
  return { id, email, name, company, created_at };
}

/** Parse a positive-integer id path param; anything else is "not found". */
function idParam(req: Request): number | null {
  const raw = req.params.id as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  db: Database.Database;
  session: SessionConfig;
  /** Directory holding the stored document files. */
  documentsDir: string;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional PS-07 Audit integration; defaults to a no-op (standalone). */
  platform?: PlatformHooks;
  /**
   * The modules that may ask this one for something (PEER_CALLERS, server/peer-callers.ts). When set, it is the
   * only credential that opens GET /api/summary — the shell's read of this
   * module. Unset means the endpoint is closed, which is the standalone
   * default. There is no handoff route here: this module's users are not
   * staff, so it is not embeddable.
   */
  serviceToken?: PeerTokens;
  /** The example accounts are loaded: the sign-in screen may print them. */
  demoAccounts?: boolean;
}

export function createApp({ db, hardening, session, documentsDir, staticDir, platform = noopPlatform, serviceToken, demoAccounts = false }: AppOptions): express.Express {
  // Compute the equal-work dummy hash now, at startup and off the event loop,
  // so no request ever pays for generating it. Otherwise the first login
  // against an unknown account would be measurably slower than every later
  // one — a timing difference this hash exists to remove.
  void dummyPasswordHash();

  const app = express();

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

  // Every session is a row too, so signing out can end it (auth.ts).
  const ledger = openLedger(db);
  const customerById = db.prepare('SELECT * FROM customers WHERE id = ?');
  const customerByEmail = db.prepare('SELECT * FROM customers WHERE email = ?');

  const issueSession = (res: Response, customer: CustomerRow): void => {
    const token = createToken(session, ledger, {
      customerId: customer.id,
      tokenVersion: customer.token_version,
    });
    res.setHeader('Set-Cookie', sessionCookie(session, token));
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

  // What the sign-in screen may print, before anyone has signed in.
  app.get('/api/auth-mode', (_req, res) => {
    res.json({ demoAccounts });
  });

  app.post('/api/login', (req, res, next) => {
    void (async () => {
      const { email, password } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof email !== 'string' || typeof password !== 'string') {
        res.status(422).json({ error: 'Email and password are required' });
        return;
      }
      const customer = customerByEmail.get(email.trim().toLowerCase()) as CustomerRow | undefined;
      // Verify against a dummy hash on unknown emails so timing does not
      // reveal whether an account exists. The await keeps that work off the
      // event loop — see server/auth.ts.
      const ok = await verifyPassword(
        password,
        // Also for a customer without a password yet (import.ts): a quick "no"
        // would tell that the account exists.
        customer?.password_hash.startsWith('scrypt:') ? customer.password_hash : await dummyPasswordHash(),
      );
      if (!customer || !ok) {
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }
      issueSession(res, customer);
      res.json({ customer: profileOf(customer) });
    })().catch(next);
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

  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(documentsDir), secret: session.secret, audit: platform.audit });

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
    if (!peerMay(serviceToken, req.headers['x-service-token'], 'read')) {
      res.status(401).json({ error: 'Service token required' });
      return;
    }
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>)));
  });

  // ── Everything below requires a valid customer session ───────────────
  app.use('/api', (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const claims = token ? verifyToken(session, token) : null;
    if (claims) {
      const customer = customerById.get(claims.customerId) as CustomerRow | undefined;
      // Token versions must match: bumping the version on password change
      // invalidates every previously issued token for the account.
      if (customer && customer.token_version === claims.tokenVersion && ledger.isLive(claims.sessionId)) {
        // A write another site's page made with this cookie (auth.ts).
        if (crossSiteWrite(req, hardening?.corsOrigins ?? [])) {
          res.status(403).json({ error: 'Cross-site request refused' });
          return;
        }
        res.locals.customer = customer;
        res.locals.sessionId = claims.sessionId;
        next();
        return;
      }
    }
    res.status(401).json({ error: 'Authentication required' });
  });

  const me = (res: Response): CustomerRow => res.locals.customer as CustomerRow;

  app.post('/api/logout', (_req, res) => {
    // Revoked, not only cleared: a copy of this cookie is worth nothing afterwards.
    ledger.revoke(res.locals.sessionId as string);
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  // Sign out on every device: the token version every session carries moves
  // on, as a password change does, so none of them verifies any more.
  app.post('/api/sessions/sign-out-everywhere', (_req, res) => {
    const customer = me(res);
    db.prepare('UPDATE customers SET token_version = token_version + 1 WHERE id = ?').run(customer.id);
    const revoked = ledger.revokeSubject(String(customer.id));
    void platform.audit({ actor: `customer:${me(res).id}`, action: 'sessions.revoked', resource: `customer:${customer.id}` });
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ revoked });
  });

  // ── Account ──────────────────────────────────────────────────────────
  app.get('/api/me', (_req, res) => {
    res.json({ customer: profileOf(me(res)) });
  });

  app.post('/api/me/password', (req, res, next) => {
    void (async () => {
    const { currentPassword, newPassword } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      res.status(422).json({ error: 'Current and new password are required' });
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      res.status(422).json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      return;
    }
    const customer = me(res);
    if (!(await verifyPassword(currentPassword, customer.password_hash))) {
      res.status(401).json({ error: 'Current password is incorrect' });
      return;
    }
    const nextVersion = customer.token_version + 1;
    db.prepare('UPDATE customers SET password_hash = ?, token_version = ? WHERE id = ?').run(
      await hashPassword(newPassword),
      nextVersion,
      customer.id,
    );
    // Old tokens are now invalid; keep this session alive with a fresh one.
    issueSession(res, { ...customer, token_version: nextVersion });
    void platform.audit({ actor: `customer:${customer.id}`, action: 'password.changed', resource: `customer:${customer.id}` });
    res.json({ ok: true });
    })().catch(next);
  });

  // ── Orders (always scoped to the signed-in customer) ─────────────────
  app.get('/api/orders', (req, res) => {
    const clauses = ['o.customer_id = ?'];
    const params: (string | number)[] = [me(res).id];

    const status = str(req.query.status);
    if (status) {
      if (!isOrderStatus(status)) {
        res.status(422).json({ error: `Unknown status "${status}"` });
        return;
      }
      clauses.push('o.status = ?');
      params.push(status);
    }

    const search = str(req.query.search);
    if (search) {
      clauses.push(
        `(o.order_no LIKE ? ESCAPE \'\\\' OR EXISTS (
           SELECT 1 FROM order_items i
           WHERE i.order_id = o.id AND (i.description LIKE ? ESCAPE \'\\\' OR i.sku LIKE ? ESCAPE \'\\\')
         ))`,
      );
      const like = likeTerm(search);
      params.push(like, like, like);
    }

    const orders = db
      .prepare(
        `SELECT ${ORDER_SUMMARY} FROM orders o
         WHERE ${clauses.join(' AND ')}
         ORDER BY o.placed_at DESC`,
      )
      .all(...params);
    res.json({ orders });
  });

  app.get('/api/orders/:id', (req, res) => {
    const id = idParam(req);
    const order = id
      ? db
          .prepare(`SELECT ${ORDER_SUMMARY} FROM orders o WHERE o.id = ? AND o.customer_id = ?`)
          .get(id, me(res).id)
      : undefined;
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const items = db
      .prepare(
        `SELECT id, sku, description, quantity, unit_price_cents
         FROM order_items WHERE order_id = ? ORDER BY id`,
      )
      .all(id);
    const events = db
      .prepare('SELECT id, status, at, note FROM order_events WHERE order_id = ? ORDER BY at, id')
      .all(id);
    const documents = db
      .prepare(
        `SELECT ${DOCUMENT_META} FROM documents d
         JOIN orders o ON o.id = d.order_id
         WHERE d.order_id = ? ORDER BY d.created_at`,
      )
      .all(id);
    res.json({ order, items, events, documents });
  });

  // ── Documents ────────────────────────────────────────────────────────
  app.get('/api/documents', (_req, res) => {
    const documents = db
      .prepare(
        `SELECT ${DOCUMENT_META} FROM documents d
         LEFT JOIN orders o ON o.id = d.order_id
         WHERE d.customer_id = ?
         ORDER BY d.created_at DESC`,
      )
      .all(me(res).id);
    res.json({ documents });
  });

  app.get('/api/documents/:id/download', (req, res) => {
    const id = idParam(req);
    const doc = id
      ? (db.prepare('SELECT filename, stored_name FROM documents WHERE id = ? AND customer_id = ?').get(
          id,
          me(res).id,
        ) as { filename: string; stored_name: string } | undefined)
      : undefined;
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    // stored_name comes exclusively from the database (written by the seed
    // and by import.ts, which makes it up), never from user input.
    const path = resolve(documentsDir, doc.stored_name);
    if (!existsSync(path)) {
      res.status(404).json({ error: 'Document file missing' });
      return;
    }
    res.download(path, doc.filename);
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
