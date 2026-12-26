import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  nowIso,
  requireAuth,
  SERVICE_HEADER,
  sessionCookie,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import { DomainError, fail, optionalInt, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { providerEntry, publicRegistry, REGISTRY } from './provider-registry.js';
import { connectionEvent, createConnection, credentialsOf, mapConnection, type ConnectionRow } from './connections.js';
import { encrypt } from './crypto.js';
import { exportSubject } from './export.js';
import { claimDelivery, MAX_WEBHOOK_PAYLOAD_BYTES, storeWebhookEvent, verifyDelivery, webhookSecretFor } from './webhooks.js';
import { guardedFetch, proxyGraphql, proxyRest, upstreamFetch, type FetchLike } from './proxy.js';
import { OPEN_EGRESS, type EgressPolicy, type ResolveHost } from './egress.js';
import { withRetry } from './retry-fetch.js';
import { DEFAULT_IMAP_LIMITS, defaultMailTransport, type ImapLimits, type MailTransport } from './imap.js';
import { acknowledge, fetchMail, mailboxCredentials, mailboxFailure, mailboxTarget, probe, type MailboxDeps } from './mailbox.js';
import { createSyncJob, listSyncJobs, mapSyncJob, runSyncJobs } from './sync.js';
import {
  beginAuthorize,
  connectionFromTokens,
  consumeState,
  exchangeCode,
  refreshToken,
  type OAuthConfig,
} from './oauth.js';
import type { FieldError, WebhookEvent } from '../shared/types.js';
import {
  approve,
  beginConnect,
  call as gatewayCall,
  catalogue,
  clientDocument,
  configureConnector,
  connectorEvents,
  disconnect,
  discover,
  finishConnect,
  listCalls,
  listConnectors,
  loadConnector,
  mapConnector,
  shownAction,
  requestConnector,
  withdrawConnector,
  type GatewayDeps,
} from './gateway.js';
import { browserClose, browserGiveFile, browserTakeFiles, browserWait, forgetSignIns, listSignIns, type BrowserSeam } from './browser.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  encryptionKey: Buffer;
  webhookSecret: string;
  /** Per-provider webhook secrets (`WEBHOOK_SECRET_<PROVIDER>`); see webhooks.ts. */
  webhookSecrets?: Record<string, string>;
  now?: () => number;
  fetchImpl?: FetchLike;
  /** Which outbound targets are allowed; index.ts passes the real policy. */
  egress?: EgressPolicy;
  /** Injectable DNS resolution for the egress check (tests). */
  resolveHost?: ResolveHost;
  oauth?: OAuthConfig;
  selfBaseUrl?: string;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** How mailbox sockets are opened (tests trust their own certificate). */
  mailTransport?: MailTransport;
  /** Timeouts and size limits for mailbox fetches (MAIL_* env vars). */
  mailLimits?: ImapLimits;
  /** Origins a connector sign-in may return the browser to (GATEWAY_RETURN_ORIGINS). */
  gatewayReturnOrigins?: readonly string[];
  /** PS-13 for the browser connector (BROWSER_URL); tests pass their own fetch. */
  browser?: BrowserSeam | null;
}

function idParam(req: Request): number | null {
  const raw = req.params.id as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}
function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}
function rawBodyOf(req: Request): string {
  return (req as Request & { rawBody?: string }).rawBody ?? '';
}

/** What a REST call through a connection may be. */
const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, encryptionKey, webhookSecret, now = Date.now } = opts;
  // Every outbound call goes through the egress guard, injected or not: a
  // test double may still be pointed at an internal URL by the same route an
  // attacker would use.
  const fetchImpl = guardedFetch(
    opts.fetchImpl ?? withRetry(upstreamFetch(opts.egress ?? OPEN_EGRESS, opts.resolveHost)),
    opts.egress ?? OPEN_EGRESS,
    opts.resolveHost,
  );
  const mail: MailboxDeps = {
    transport: opts.mailTransport ?? defaultMailTransport(),
    limits: opts.mailLimits ?? DEFAULT_IMAP_LIMITS,
    egress: opts.egress ?? OPEN_EGRESS,
    resolveHost: opts.resolveHost,
  };
  const oauth: OAuthConfig = opts.oauth ?? {};
  const selfBaseUrl = opts.selfBaseUrl ?? 'http://localhost:4005';

  const gateway: GatewayDeps = {
    db,
    key: encryptionKey,
    fetch: fetchImpl,
    now,
    selfBaseUrl,
    returnOrigins: opts.gatewayReturnOrigins ?? [],
    browser: opts.browser ? { ...opts.browser, key: encryptionKey } : null,
  };

  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-05', log: opts.logRequests === true }));
  const json = express.json({
    limit: '512kb',
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  });
  // A file for a browser to upload is larger; it is parsed on its route,
  // once the caller has proved who it is.
  app.use((req, res, next) => (req.path === '/api/gateway/browser/files/give' ? next() : json(req, res, next)));

  const loadConnection = (id: number | null): ConnectionRow => {
    const row = id ? (db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as ConnectionRow | undefined) : undefined;
    if (!row) fail(404, 'Connection not found');
    return row;
  };
  /** For everything that reaches the other system: a revoked connection opens nothing any more. */
  const liveConnection = (id: number | null): ConnectionRow => {
    const row = loadConnection(id);
    if (row.status !== 'connected') fail(409, `Connection is ${row.status}`);
    return row;
  };

  const mapWebhookEvent = (row: {
    id: number;
    provider: string;
    connection_id: number | null;
    event_type: string | null;
    signature_valid: number;
    status: string;
    received_at: string;
    processed_at: string | null;
  }): WebhookEvent => ({
    id: row.id,
    provider: row.provider,
    connection_id: row.connection_id,
    event_type: row.event_type,
    signature_valid: row.signature_valid === 1,
    status: row.status,
    received_at: row.received_at,
    processed_at: row.processed_at,
  });

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Refused deliveries are counted, not stored: keeping each one let anyone
  // who could reach the URL write to this database.
  let webhooksRejected = 0;
  const gauges: Gauge[] = [
    {
      name: 'integration_webhooks_rejected',
      help: 'Inbound webhook deliveries refused since start (bad, stale or replayed signature); none are stored.',
      value: () => webhooksRejected,
    },
    {
      name: 'integration_pending_sync_jobs',
      help: 'Sync jobs waiting to run or currently running.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM sync_jobs WHERE status IN ('pending', 'running')").get() as { n: number }).n,
    },
    {
      name: 'integration_failed_sync_jobs',
      help: 'Sync jobs that ended in failure.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM sync_jobs WHERE status = 'failed'").get() as { n: number }).n,
    },
  ];

  // Readiness: DB reachable and schema fully migrated (liveness is /api/health).
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      const pending = pendingCount(db, MIGRATIONS);
      if (pending > 0) {
        res.status(503).json({ ready: false, pending_migrations: pending });
        return;
      }
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  app.get('/api/metrics', (_req, res) => {
    res.type('text/plain').send(renderMetrics('ps-05', gauges));
  });
  app.post('/api/login', (req, res) => {
    const b = body(req);
    if (!checkCredentials(auth, b.username, b.password)) fail(401, 'Invalid username or password');
    const token = createToken(auth);
    res.setHeader('Set-Cookie', sessionCookie(auth, token));
    res.json({ token });
  });
  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  // Inbound webhook receiver — verifies the provider signature.
  app.post('/api/webhooks/:provider', (req, res) => {
    const entry = providerEntry(req.params.provider as string);
    // A mailbox has no webhooks: an "imap" delivery is someone guessing.
    if (!entry || entry.transport === 'imap') fail(404, 'Unknown provider');
    const b = body(req);
    const eventType = typeof b.type === 'string' ? b.type : (typeof req.headers['x-event-type'] === 'string' ? (req.headers['x-event-type'] as string) : null);
    const raw = rawBodyOf(req);
    if (Buffer.byteLength(raw) > MAX_WEBHOOK_PAYLOAD_BYTES) fail(413, 'Webhook payload too large');

    if (entry.signature_scheme !== 'none') {
      const provided = entry.signature_header ? req.headers[entry.signature_header] : undefined;
      if (typeof provided !== 'string' || provided.length === 0) {
        webhooksRejected++;
        fail(401, 'Missing webhook signature');
      }
      const t = now();
      const secret = webhookSecretFor(webhookSecret, entry.key, opts.webhookSecrets);
      const verdict = verifyDelivery(entry, secret, raw, provided, t);
      if (!verdict.ok) {
        webhooksRejected++;
        fail(403, verdict.reason === 'stale' ? 'Webhook timestamp is outside the tolerance window' : 'Invalid webhook signature');
      }
      if (!claimDelivery(db, entry.key, verdict, t)) {
        webhooksRejected++;
        fail(409, 'This webhook delivery was already received');
      }
      const id = storeWebhookEvent(db, { provider: entry.key, eventType, signatureValid: true, payload: raw, now: t });
      res.status(202).json({ id, signature_valid: true });
      return;
    }

    // A provider with no signature scheme (google, microsoft) posts to an
    // endpoint that is by nature unauthenticated — a real provider cannot hold
    // this stack's service token. The delivery is still accepted, but nothing
    // about it was verified, so it must not be RECORDED as verified: an
    // operator reviewing the log would otherwise see the same
    // `signature_valid: true` on a payload anyone could have sent as on one
    // whose HMAC checked out.
    const id = storeWebhookEvent(db, { provider: entry.key, eventType, signatureValid: false, payload: raw, now: now() });
    res.status(202).json({ id, signature_valid: false, signature_scheme: 'none' });
  });

  // ── Admin gate ─────────────────────────────────────────────────────
  // Two exceptions. A module reads its mailbox as a machine, with a token
  // granted `mail` — the mail routes, and the redacted list of MAILBOXES it
  // picks one from (not the other connections) — and the stack's ticker drives
  // `/api/tick` with one granted `tick`. Creating, revoking and proxying stay
  // an administrator's. On a machine route, a presented token decides the
  // request: a wrong one is refused, not retried as an admin.
  // The connector gateway's two public routes: the client document remote
  // sign-in servers fetch to learn who we are (CIMD), and the address they
  // send the browser back to. The callback trusts nothing but its single-use
  // state, and only ever redirects to an allowed origin.
  app.get('/oauth/client.json', (_req, res) => {
    res.set('cache-control', 'public, max-age=3600').json(clientDocument(selfBaseUrl));
  });
  app.get('/oauth/callback', async (req, res) => {
    res.redirect(303, await finishConnect(gateway, req.query as Record<string, unknown>));
  });

  const adminGate = requireAuth(auth, { fetch: opts.identityFetch });
  const machineScope = (req: Request): string | null => {
    if (req.method === 'POST' && /^\/connections\/\d+\/mail\/(probe|fetch|ack)$/.test(req.path)) return 'mail';
    if (req.method === 'GET' && req.path === '/connections' && req.query.provider === 'imap') return 'mail';
    if (req.method === 'POST' && req.path === '/tick') return 'tick';
    if (req.method === 'GET' && req.path === '/export') return 'export';
    // The module that runs agents (MOD-18) — it decides who may request and
    // who may approve, and names the person on every write.
    if (req.path.startsWith('/gateway/')) return 'connectors';
    return null;
  };
  app.use('/api', (req, res, next) => {
    const scope = machineScope(req);
    if (scope !== null && req.headers[SERVICE_HEADER] !== undefined) {
      const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
      if (!admission.ok) fail(admission.status, admission.error);
      next();
      return;
    }
    adminGate(req, res, next);
  });

  /**
   * Subject access / portability: everything this service holds about one
   * person (server/export.ts). A caller granted `export` — the operator's own
   * token (deploy/export-subject.mjs), or the admin.
   */
  app.get('/api/export', (req, res) => {
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, subject, nowIso(now())));
  });

  app.get('/api/providers', (_req, res) => {
    res.json({ providers: publicRegistry() });
  });

  // ── Connections ────────────────────────────────────────────────────
  app.get('/api/connections', (req, res) => {
    const provider = typeof req.query.provider === 'string' ? req.query.provider : null;
    const rows = (provider
      ? db.prepare('SELECT * FROM connections WHERE provider = ? ORDER BY id').all(provider)
      : db.prepare('SELECT * FROM connections ORDER BY id').all()) as ConnectionRow[];
    res.json({ connections: rows.map(mapConnection) });
  });

  app.post('/api/connections', (req, res) => {
    const b = body(req);
    const provider = reqText(b, 'provider', 60);
    if (!providerEntry(provider)) fail(422, 'Validation failed', [{ field: 'provider', message: 'unknown provider' }]);
    const name = reqText(b, 'name', 200);
    let credentials = (b.credentials ?? {}) as Record<string, unknown>;
    let scopes = typeof b.scopes === 'string' ? b.scopes : '';
    let externalAccount = typeof b.external_account === 'string' ? b.external_account : null;
    if (providerEntry(provider)!.transport === 'imap') {
      // A mailbox is refused at creation if it could never be opened —
      // plaintext, no host, no password — not at the first fetch.
      const target = mailboxCredentials(credentials);
      credentials = { ...target };
      scopes = target.mailbox;
      externalAccount = `${target.username} @ ${target.host}`;
    }
    const row = createConnection(db, encryptionKey, { provider, name, credentials, scopes, externalAccount }, now());
    res.status(201).json({ connection: mapConnection(row) });
  });

  app.get('/api/connections/:id', (req, res) => {
    res.json({ connection: mapConnection(loadConnection(idParam(req))) });
  });

  app.delete('/api/connections/:id', (req, res) => {
    const row = loadConnection(idParam(req));
    // The credentials go with it: what is no longer to be used need not be kept.
    db.prepare(`UPDATE connections SET status = 'disconnected', credentials_encrypted = '', updated_at = ? WHERE id = ?`).run(nowIso(now()), row.id);
    connectionEvent(db, row.id, 'revoked', {}, now());
    res.json({ ok: true });
  });

  app.post('/api/connections/:id/refresh', (req, res, next) => {
    void (async () => {
      const row = liveConnection(idParam(req));
      const creds = credentialsOf(encryptionKey, row);
      const tokens = await refreshToken(creds, oauth[row.provider], fetchImpl, now());
      if (tokens) {
        // Re-encrypt the rotated credentials at rest in place.
        const blob = encrypt(
          encryptionKey,
          JSON.stringify({ access_token: tokens.access_token, refresh_token: tokens.refresh_token }),
        );
        db.prepare('UPDATE connections SET credentials_encrypted = ?, expires_at = ?, updated_at = ? WHERE id = ? AND status = \'connected\'').run(
          blob,
          tokens.expires_at ?? null,
          nowIso(now()),
          row.id,
        );
      } else {
        db.prepare('UPDATE connections SET updated_at = ? WHERE id = ?').run(nowIso(now()), row.id);
      }
      connectionEvent(db, row.id, 'refreshed', { real: tokens !== null }, now());
      res.json({
        ok: true,
        refreshed: tokens !== null,
        connection: mapConnection(db.prepare('SELECT * FROM connections WHERE id = ?').get(row.id) as ConnectionRow),
      });
    })().catch(next);
  });

  // OAuth connect flow (string provider, distinct from the numeric :id routes).
  app.get('/api/connections/:provider/authorize', (req, res) => {
    const entry = providerEntry(req.params.provider as string);
    if (!entry) fail(404, 'Unknown provider');
    const name = typeof req.query.name === 'string' ? req.query.name : `${entry.name} connection`;
    res.redirect(
      302,
      beginAuthorize(db, entry.key, { name, providerConfig: oauth[entry.key], selfBaseUrl }, now()),
    );
  });
  app.get('/api/connections/:provider/callback', (req, res, next) => {
    void (async () => {
      const entry = providerEntry(req.params.provider as string);
      if (!entry) fail(404, 'Unknown provider');
      const stateRow = consumeState(db, entry.key, req.query.state, now());
      if (!stateRow) fail(400, 'Invalid or expired OAuth state');
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (!code) fail(422, 'code is required');
      const redirectUri = `${selfBaseUrl}/api/connections/${entry.key}/callback`;
      const tokens = await exchangeCode(code, redirectUri, oauth[entry.key], fetchImpl, now());
      const connection = connectionFromTokens(
        db,
        encryptionKey,
        entry.key,
        stateRow.name ?? `${entry.name} connection`,
        tokens,
        now(),
      );
      res.status(201).json({ connection: mapConnection(connection) });
    })().catch(next);
  });

  // ── Proxy (REST + GraphQL) ─────────────────────────────────────────
  const httpEntry = (row: ConnectionRow) => {
    const entry = providerEntry(row.provider);
    if (!entry) fail(404, 'Unknown provider');
    if (entry.transport === 'imap') fail(422, 'Connection is a mailbox, not an HTTP API — use /mail/fetch');
    return entry;
  };

  app.post('/api/connections/:id/proxy', async (req, res) => {
    const row = liveConnection(idParam(req));
    const entry = httpEntry(row);
    const b = body(req);
    // Both go to `fetch` as they are: a method it does not know, or a query
    // that is no list of names and values, threw there and answered 500.
    const method = b.method === undefined ? 'GET' : typeof b.method === 'string' ? b.method.toUpperCase() : '';
    if (!PROXY_METHODS.has(method)) fail(422, 'Validation failed', [{ field: 'method', message: `must be one of ${[...PROXY_METHODS].join(', ')}` }]);
    const query = b.query ?? {};
    if (typeof query !== 'object' || Array.isArray(query) || !Object.values(query).every((v) => ['string', 'number', 'boolean'].includes(typeof v))) {
      fail(422, 'Validation failed', [{ field: 'query', message: 'must be an object of names and values' }]);
    }
    const result = await proxyRest(
      entry,
      credentialsOf(encryptionKey, row),
      {
        method,
        path: typeof b.path === 'string' ? b.path : '/',
        query: query as Record<string, string>,
        body: b.body,
      },
      fetchImpl,
    );
    res.status(result.ok ? 200 : 502).json({ status: result.status, body: result.body });
  });

  app.post('/api/connections/:id/graphql', async (req, res) => {
    const row = liveConnection(idParam(req));
    const entry = httpEntry(row);
    const b = body(req);
    const query = reqText(b, 'query', 20000);
    const result = await proxyGraphql(
      entry,
      credentialsOf(encryptionKey, row),
      { query, variables: (b.variables ?? {}) as Record<string, unknown> },
      fetchImpl,
    );
    res.status(result.ok ? 200 : 502).json({ status: result.status, body: result.body });
  });

  // ── Mailboxes (provider imap) ──────────────────────────────────────
  // A failure is recorded on the connection (what failed, never the
  // content) and answered 502: the mailbox failed, not this service.
  const withMailbox = async <T>(req: Request, operation: string, run: (target: ReturnType<typeof mailboxTarget>) => Promise<T>): Promise<T> => {
    const row = loadConnection(idParam(req));
    if (providerEntry(row.provider)?.transport !== 'imap') fail(422, 'Connection is not a mailbox');
    if (row.status !== 'connected') fail(409, `Connection is ${row.status}`);
    try {
      return await run(mailboxTarget(credentialsOf(encryptionKey, row)));
    } catch (err) {
      const mapped = mailboxFailure(err);
      if (mapped.status === 502 || mapped.status === 403) connectionEvent(db, row.id, 'error', { operation, error: mapped.message, reason: mapped.details[0]?.message ?? null }, now());
      throw mapped;
    }
  };

  // While the mail server answers, step by step, this request's own socket is
  // idle — and REQUEST_TIMEOUT_MS (hardening.ts, 30 s) would close it with the
  // mail still coming. As long as MOD-12 waits (its MAIL_READ_TIMEOUT_MS).
  app.use('/api/connections/:id/mail', (req, _res, next) => {
    const limit = opts.hardening?.requestTimeoutMs ?? 0;
    if (limit > 0) req.socket.setTimeout?.(Math.max(limit, 10 * 60_000));
    next();
  });

  app.post('/api/connections/:id/mail/probe', async (req, res) => {
    res.json(await withMailbox(req, 'probe', (target) => probe(target, mail)));
  });

  app.post('/api/connections/:id/mail/fetch', async (req, res) => {
    const limit = optionalInt(body(req), 'limit', 1, 100) ?? 20;
    res.json(await withMailbox(req, 'fetch', (target) => fetchMail(target, mail, limit)));
  });

  app.post('/api/connections/:id/mail/ack', async (req, res) => {
    const b = body(req);
    const uidvalidity = optionalInt(b, 'uidvalidity', 1, 4294967295);
    const uids = b.uids;
    const errors: FieldError[] = [];
    if (uidvalidity === undefined) errors.push({ field: 'uidvalidity', message: 'is required — the value the fetch returned' });
    if (!Array.isArray(uids) || uids.length > 500 || !uids.every((u) => Number.isInteger(u) && u > 0 && u <= 4294967295)) {
      errors.push({ field: 'uids', message: 'must be a list of up to 500 message UIDs' });
    }
    if (errors.length > 0) fail(422, 'Validation failed', errors);
    const acknowledged = await withMailbox(req, 'ack', (target) => acknowledge(target, mail, uidvalidity!, uids as number[]));
    res.json({ acknowledged });
  });

  // ── Webhook event log ──────────────────────────────────────────────
  // Paged: one row per inbound delivery from a provider.
  app.get('/api/webhook-events', (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const rows = db
      .prepare('SELECT * FROM webhook_events ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as Parameters<typeof mapWebhookEvent>[0][];
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM webhook_events').get() as { n: number };
    res.json({ webhook_events: rows.map(mapWebhookEvent), total: n, limit, offset });
  });
  app.get('/api/webhook-events/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? db.prepare('SELECT * FROM webhook_events WHERE id = ?').get(id) : undefined;
    if (!row) fail(404, 'Webhook event not found');
    res.json({ webhook_event: mapWebhookEvent(row as Parameters<typeof mapWebhookEvent>[0]) });
  });

  // ── Sync jobs ──────────────────────────────────────────────────────
  app.post('/api/connections/:id/sync', (req, res) => {
    const row = liveConnection(idParam(req));
    const kind = reqText(body(req), 'kind', 120);
    res.status(201).json({ sync_job: mapSyncJob(createSyncJob(db, row.id, kind, now())) });
  });
  app.get('/api/sync-jobs', (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const { rows, total } = listSyncJobs(db, { limit, offset });
    res.json({ sync_jobs: rows.map(mapSyncJob), total, limit, offset });
  });
  // Drive the sync worker once: advance every pending job to done.
  app.post('/api/tick', (_req, res) => {
    const ran = runSyncJobs(db, undefined, now());
    res.json({ ran });
  });

  // ── Connector gateway (server/gateway.ts) ──────────────────────────
  const actorOf = (b: Record<string, unknown>): string => {
    // A machine caller must name the person; an administrator's session is the admin.
    if (typeof b.actor === 'string' && b.actor.trim() !== '') return b.actor.trim().toLowerCase().slice(0, 320);
    return 'admin';
  };
  const personOf = (raw: unknown, field = 'person'): string => {
    // The caller's name for the person: an email at PS-01, the local admin's name standalone.
    if (typeof raw !== 'string' || !/^\S{1,320}$/.test(raw.trim())) fail(422, 'Validation failed', [{ field, message: 'must name the person' }]);
    return (raw as string).trim().toLowerCase();
  };
  app.get('/api/gateway/connectors', (_req, res) => {
    res.json({ connectors: listConnectors(db, now()) });
  });
  app.post('/api/gateway/connectors', (req, res) => {
    const b = body(req);
    const row = requestConnector(db, { name: reqText(b, 'name', 120), kind: reqText(b, 'kind', 20), template: b.template, reason: b.reason, actor: actorOf(b) }, now());
    res.status(201).json({ connector: mapConnector(db, row, now()) });
  });
  app.get('/api/gateway/connectors/:id', (req, res) => {
    const id = idParam(req) ?? fail(404, 'Connector not found');
    res.json({ connector: mapConnector(db, loadConnector(db, id), now()), events: connectorEvents(db, id) });
  });
  app.put('/api/gateway/connectors/:id/settings', (req, res) => {
    const b = body(req);
    const row = configureConnector(gateway, idParam(req) ?? fail(404, 'Connector not found'), b, actorOf(b));
    res.json({ connector: mapConnector(db, row, now()) });
  });
  app.post('/api/gateway/connectors/:id/discover', async (req, res) => {
    const b = body(req);
    const actor = actorOf(b);
    const offered = await discover(gateway, idParam(req) ?? fail(404, 'Connector not found'), b.person === undefined ? actor : personOf(b.person), actor);
    res.json({ offered: offered.map(shownAction) });
  });
  app.post('/api/gateway/connectors/:id/test', async (req, res) => {
    const b = body(req);
    const actor = actorOf(b);
    const out = await gatewayCall(gateway, {
      connector_id: idParam(req) ?? fail(404, 'Connector not found'),
      action: reqText(b, 'action', 60),
      arguments: b.arguments ?? {},
      person: b.person === undefined ? actor : personOf(b.person),
      test: true,
    });
    res.json(out);
  });
  app.post('/api/gateway/connectors/:id/approve', (req, res) => {
    const b = body(req);
    const row = approve(gateway, idParam(req) ?? fail(404, 'Connector not found'), b.actions, actorOf(b));
    res.json({ connector: mapConnector(db, row, now()) });
  });
  app.post('/api/gateway/connectors/:id/withdraw', (req, res) => {
    const b = body(req);
    const reason = typeof b.reason === 'string' ? b.reason.slice(0, 500) : '';
    const row = withdrawConnector(db, idParam(req) ?? fail(404, 'Connector not found'), actorOf(b), reason, now());
    res.json({ connector: mapConnector(db, row, now()) });
  });
  app.post('/api/gateway/connectors/:id/connect', async (req, res) => {
    const b = body(req);
    res.json(await beginConnect(gateway, idParam(req) ?? fail(404, 'Connector not found'), personOf(b.person), b.return_to));
  });
  app.delete('/api/gateway/connectors/:id/accounts/:person', (req, res) => {
    const id = idParam(req) ?? fail(404, 'Connector not found');
    loadConnector(db, id);
    const removed = disconnect(db, id, personOf(req.params.person), actorOf({ actor: req.query.actor }), now());
    if (!removed) fail(404, 'No account connected');
    res.status(204).end();
  });
  app.get('/api/gateway/catalogue', (req, res) => {
    const person = typeof req.query.person === 'string' && req.query.person !== '' ? personOf(req.query.person) : null;
    res.json({ actions: catalogue(gateway, person) });
  });
  app.post('/api/gateway/call', async (req, res) => {
    const b = body(req);
    const connectorId = Number(b.connector_id);
    if (!Number.isInteger(connectorId) || connectorId < 1) fail(422, 'Validation failed', [{ field: 'connector_id', message: 'is required' }]);
    const out = await gatewayCall(gateway, {
      connector_id: connectorId,
      action: reqText(b, 'action', 60),
      arguments: b.arguments ?? {},
      person: personOf(b.person),
      run_id: typeof b.run_id === 'string' ? b.run_id.slice(0, 100) : null,
      company_data: b.company_data === true,
      approved_by: typeof b.approved_by === 'string' ? b.approved_by.trim().slice(0, 320) : null,
      idempotency_key: typeof b.idempotency_key === 'string' && b.idempotency_key !== '' ? b.idempotency_key.slice(0, 200) : null,
      repeat: b.repeat === true,
      agent: typeof b.agent === 'string' ? b.agent : null,
    });
    res.json(out);
  });
  // The browser connector's waits and ends (server/browser.ts): the run's
  // caller waits here while its person signs in or says yes, and closes the
  // browser when the run is over. Only for that run and that person.
  const browserRun = (b: Record<string, unknown>) => {
    const connectorId = Number(b.connector_id);
    if (!Number.isInteger(connectorId) || connectorId < 1) fail(422, 'Validation failed', [{ field: 'connector_id', message: 'is required' }]);
    const row = loadConnector(db, connectorId);
    if (row.kind !== 'browser') fail(404, 'Not a browser connector');
    return { connectorId, person: personOf(b.person), runId: reqText(b, 'run_id', 100) };
  };
  app.post('/api/gateway/browser/wait', async (req, res) => {
    const b = body(req);
    const wait = Number(b.wait);
    if (!Number.isInteger(wait) || wait < 1) fail(422, 'Validation failed', [{ field: 'wait', message: 'is required' }]);
    const timeout = typeof b.timeout_ms === 'number' ? b.timeout_ms : 20_000;
    res.json({ result: await browserWait(db, gateway.browser ?? null, { ...browserRun(b), wait, timeoutMs: timeout }, () => nowIso(now())) });
  });
  app.post('/api/gateway/browser/close', async (req, res) => {
    await browserClose(db, gateway.browser ?? null, browserRun(body(req)), () => nowIso(now()));
    res.json({ ok: true });
  });
  app.post('/api/gateway/browser/files/give', express.json({ limit: '14mb' }), async (req, res) => {
    const b = body(req);
    res.status(201).json({ file: await browserGiveFile(db, gateway.browser ?? null, { ...browserRun(b), name: reqText(b, 'name', 200), content: typeof b.content === 'string' ? b.content : '' }) });
  });
  app.post('/api/gateway/browser/files/take', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ files: await browserTakeFiles(db, gateway.browser ?? null, browserRun(body(req))) });
  });
  // A person's remembered sign-ins: theirs to see and to delete, one by one
  // or all at once (when they leave). The caller names the person, as for
  // every gateway route; the cookies themselves never leave this service.
  app.get('/api/gateway/browser/sign-ins', (req, res) => {
    res.json({ sign_ins: listSignIns(db, personOf((req.query as Record<string, unknown>).person), nowIso(now())) });
  });
  app.delete('/api/gateway/browser/sign-ins/:id', (req, res) => {
    const id = idParam(req) ?? fail(404, 'Sign-in not found');
    if (forgetSignIns(db, personOf((req.query as Record<string, unknown>).person), id) === 0) fail(404, 'Sign-in not found');
    res.status(204).end();
  });
  app.delete('/api/gateway/browser/sign-ins', (req, res) => {
    res.json({ deleted: forgetSignIns(db, personOf((req.query as Record<string, unknown>).person), null) });
  });
  app.get('/api/gateway/calls', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset } = pageParams(q);
    const connectorId = typeof q.connector_id === 'string' && /^\d+$/.test(q.connector_id) ? Number(q.connector_id) : null;
    res.json({ ...listCalls(db, { connector_id: connectorId, person: typeof q.person === 'string' ? q.person : null, run_id: typeof q.run_id === 'string' ? q.run_id : null }, limit, offset), limit, offset });
  });

  // ── Terminal error middleware ──────────────────────────────────────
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

// Re-export for tests/tools that want the registry keys.
export { REGISTRY };
