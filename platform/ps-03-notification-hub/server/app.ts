import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { isChannelType } from '../shared/types.js';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  nowIso,
  parseBearer,
  SERVICE_HEADER,
  sessionCookie,
  requireAuth,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import type { TwilioConfig } from './providers/twilio-sms.js';
import type { SmtpConfig } from './providers/smtp-email.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import type { EgressPolicy, ResolveHost } from './egress.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import { latestTemplate, mapTemplate, renderTemplate, type TemplateRow } from './templates.js';
import { enqueue, mapChannel, mapMessage, tick, type ChannelRow, type MessageRow } from './queue.js';
import { buildResolver } from './providers/registry.js';
import type { FetchLike, ProviderResolver } from './providers/index.js';
import { exportSubject } from './export.js';
import { fromAlertmanager, parseOps, recordOps } from './ops.js';
import {
  effectivePrefs,
  notifyTick,
  parseEvent,
  readOverrides,
  readSettings,
  recordEvent,
  saveSubscription,
  writeOverrides,
  writeSettings,
  type NotifyDeps,
  type SubscriptionRow,
} from './notify.js';
import { DEFAULT_PUSH_HOSTS, vapidPublicKey, type PushFetch } from './webpush.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  now?: () => number;
  /** Override provider resolution (tests). Otherwise built from config. */
  resolve?: ProviderResolver;
  resendApiKey?: string | null;
  smtp?: SmtpConfig | null;
  mailFrom?: string | null;
  twilio?: TwilioConfig | null;
  fetchImpl?: FetchLike;
  /** Days to keep terminal (sent/dead) messages; pruned on tick. 0 = keep. */
  retentionDays?: number;
  /** Which chat-webhook targets a channel may post to; index.ts passes it. */
  egress?: EgressPolicy;
  /** Injectable DNS resolution for the egress check (tests). */
  resolveHost?: ResolveHost;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** The stack's VAPID key (RFC 8292); null = push off, mail and digests only. */
  vapid?: { privateKey: string; subject: string } | null;
  /** Push services a subscription may point at. */
  pushAllowedHosts?: string[];
  /** Injectable fetch for push delivery (tests). */
  pushFetch?: PushFetch;
}

function idParam(req: Request): number | null {
  const raw = req.params.id as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, now = Date.now } = opts;
  const resolve =
    opts.resolve ??
    buildResolver({
      resendApiKey: opts.resendApiKey ?? null,
      smtp: opts.smtp ?? null,
      mailFrom: opts.mailFrom ?? null,
      twilio: opts.twilio ?? null,
      fetchImpl: opts.fetchImpl,
      egress: opts.egress,
      resolveHost: opts.resolveHost,
    });

  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-03', log: opts.logRequests === true }));
  app.use(express.json({ limit: '256kb' }));

  const channelByName = (name: string): ChannelRow | undefined =>
    db.prepare('SELECT * FROM channels WHERE name = ?').get(name) as ChannelRow | undefined;

  // ── Public routes ──────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [
    {
      name: 'notification_dead_messages',
      help: 'Messages that exhausted their delivery retries.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'dead'").get() as { n: number }).n,
    },
    {
      name: 'notification_queued_messages',
      help: 'Messages waiting to be sent or retried.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status IN ('queued', 'failed')").get() as { n: number }).n,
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
    res.type('text/plain').send(renderMetrics('ps-03', gauges));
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

  /**
   * A machine caller granted `scope`, or the matching 401/403. The scopes:
   * `send` (a message to an address), `events` (a notification for people),
   * `people` (a person's devices, preferences and feed — the shells, acting
   * for whoever is signed into them), `settings` (the stack's defaults),
   * `ops` (the stack reporting on itself), `tick`.
   */
  const requireService = (req: Request, scope: string, provided: unknown = req.headers[SERVICE_HEADER]): void => {
    const admission = admitService(auth, provided, scope);
    if (!admission.ok) fail(admission.status, admission.error);
  };

  // Submit a message — a caller granted `send`.
  app.post('/api/send', (req, res) => {
    requireService(req, 'send');

    const b = body(req);
    const channelName = reqText(b, 'channel', 120);
    const to = reqText(b, 'to', 320);
    const channel = channelByName(channelName);
    if (!channel) fail(404, 'Channel not found');
    const variables = (b.variables ?? {}) as Record<string, unknown>;
    const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;

    let subject: string | null = null;
    let text: string;
    let templateKey: string | null = null;
    if (typeof b.template_key === 'string') {
      const tpl = latestTemplate(db, b.template_key);
      if (!tpl) fail(404, 'Template not found');
      templateKey = tpl.key;
      const rendered = renderTemplate(tpl, variables);
      subject = rendered.subject;
      text = rendered.body;
    } else {
      subject = typeof b.subject === 'string' ? b.subject : null;
      text = reqText(b, 'body', 20000);
    }

    const enqueued = enqueue(db, {
      channelId: channel.id,
      templateKey,
      to,
      subject,
      body: text,
      variables,
      idempotencyKey,
      now: now(),
    });
    res.status(enqueued.created ? 201 : 200).json({ message: mapMessage(enqueued.message) });
  });

  // ── Person notifications (service token) ───────────────────────────
  // Called by the modules (events) and by the shells on behalf of the person
  // signed into them (devices, preferences, the feed). The shell has checked
  // who that person is; this service trusts a token granted `people` for it —
  // which is why only the shells hold that grant. See server/notify.ts.
  const recipientOf = (value: unknown): string => {
    const r = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(r) || r.length > 320) {
      fail(422, 'Validation failed', [{ field: 'recipient', message: 'must be an email address' }]);
    }
    return r;
  };
  const pushHosts = opts.pushAllowedHosts ?? DEFAULT_PUSH_HOSTS;
  const notifyDeps: NotifyDeps = { vapid: opts.vapid ?? null, pushFetch: opts.pushFetch };

  // Public: a browser needs it to subscribe, and it is a public key.
  app.get('/api/push/public-key', (_req, res) => {
    res.json({ public_key: opts.vapid ? vapidPublicKey(opts.vapid.privateKey) : null });
  });

  app.post('/api/events', (req, res) => {
    requireService(req, 'events');
    const input = parseEvent(body(req));
    res.status(201).json(recordEvent(db, input, now()));
  });

  app.post('/api/push/subscriptions', (req, res) => {
    requireService(req, 'people');
    if (!opts.vapid) fail(409, 'Push is not configured on this stack (VAPID_PRIVATE_KEY)');
    const b = body(req);
    const row = saveSubscription(
      db,
      recipientOf(b.recipient),
      b.subscription,
      typeof b.device === 'string' ? b.device : null,
      pushHosts,
      now(),
    );
    res.status(201).json({ device: { id: row.id, device: row.device, created_at: row.created_at } });
  });

  app.get('/api/push/subscriptions', (req, res) => {
    requireService(req, 'people');
    const rows = db
      .prepare('SELECT * FROM push_subscriptions WHERE recipient = ? ORDER BY id')
      .all(recipientOf(req.query.recipient)) as SubscriptionRow[];
    // Never the endpoint or the keys: the list is for "which devices get my pushes".
    res.json({ devices: rows.map((r) => ({ id: r.id, device: r.device, created_at: r.created_at, last_sent_at: r.last_sent_at })) });
  });

  /**
   * Stop pushing to a device (`endpoint`), or to every device of the person
   * (no endpoint) — the shells call the second on "sign out everywhere".
   */
  app.post('/api/push/subscriptions/remove', (req, res) => {
    requireService(req, 'people');
    const b = body(req);
    const recipient = recipientOf(b.recipient);
    const removed =
      typeof b.endpoint === 'string'
        ? db.prepare('DELETE FROM push_subscriptions WHERE recipient = ? AND endpoint = ?').run(recipient, b.endpoint).changes
        : typeof b.id === 'number'
          ? db.prepare('DELETE FROM push_subscriptions WHERE recipient = ? AND id = ?').run(recipient, b.id).changes
          : // "Everywhere else": the device asking keeps its own subscription.
            db
              .prepare('DELETE FROM push_subscriptions WHERE recipient = ? AND endpoint IS NOT ?')
              .run(recipient, typeof b.except_endpoint === 'string' ? b.except_endpoint : null).changes;
    res.json({ removed });
  });

  app.get('/api/prefs', (req, res) => {
    requireService(req, 'people');
    const recipient = recipientOf(req.query.recipient);
    res.json({ prefs: effectivePrefs(db, recipient), overrides: readOverrides(db, recipient), defaults: readSettings(db).defaults });
  });

  app.put('/api/prefs', (req, res) => {
    requireService(req, 'people');
    const b = body(req);
    res.json({ prefs: writeOverrides(db, recipientOf(b.recipient), b.prefs, now()) });
  });

  /** The stack's defaults. The shell lets only an administrator reach this. */
  app.get('/api/notify/settings', (req, res) => {
    requireService(req, 'settings');
    res.json(readSettings(db));
  });

  app.put('/api/notify/settings', (req, res) => {
    requireService(req, 'settings');
    res.json(writeSettings(db, body(req), now()));
  });

  // ── The stack about itself (server/ops.ts) ──────────────────────────
  app.post('/api/ops/events', (req, res) => {
    requireService(req, 'ops');
    res.status(201).json(recordOps(db, parseOps(body(req)), now()));
  });

  /**
   * Alertmanager's webhook. It presents its own token (granted `ops`) as a Bearer
   * credential (`http_config.authorization`), not as our header.
   */
  app.post('/api/alerts/alertmanager', (req, res) => {
    requireService(req, 'ops', parseBearer(req.headers.authorization) ?? req.headers[SERVICE_HEADER]);
    let recorded = 0;
    for (const event of fromAlertmanager(body(req))) recorded += recordOps(db, event, now()).recorded;
    res.json({ recorded });
  });

  /**
   * The person's notifications, newest first — the in-app list. Paged like
   * every growing list; it used to stop silently at 50 with no way past.
   */
  app.get('/api/notifications', (req, res) => {
    requireService(req, 'people');
    const recipient = recipientOf(req.query.recipient);
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const rows = db
      .prepare(
        `SELECT id, module, kind, category, urgency, title, detail, href, state, created_at, delivered_at
           FROM notify_events WHERE recipient = ? AND state != 'muted' ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(recipient, limit, offset);
    const { n } = db
      .prepare(`SELECT COUNT(*) AS n FROM notify_events WHERE recipient = ? AND state != 'muted'`)
      .get(recipient) as { n: number };
    res.json({ notifications: rows, total: n, limit, offset });
  });

  // ── Admin gate ─────────────────────────────────────────────────────
  // Two machine exceptions: the stack's ticker drives `/api/tick` with a token
  // granted `tick`, and the operator's subject export reads `/api/export` with
  // one granted `export`. Presenting a token commits the request to it — a wrong one
  // is refused here, not retried as an admin.
  const adminGate = requireAuth(auth, { fetch: opts.identityFetch });
  app.use('/api', (req, res, next) => {
    const scope = req.method === 'POST' && req.path === '/tick' ? 'tick' : req.method === 'GET' && req.path === '/export' ? 'export' : null;
    if (scope !== null && req.headers[SERVICE_HEADER] !== undefined) {
      requireService(req, scope);
      next();
      return;
    }
    adminGate(req, res, next);
  });

  // ── Channels ───────────────────────────────────────────────────────
  app.get('/api/channels', (_req, res) => {
    const rows = db.prepare('SELECT * FROM channels ORDER BY id').all() as ChannelRow[];
    res.json({ channels: rows.map(mapChannel) });
  });

  app.post('/api/channels', (req, res) => {
    const b = body(req);
    const type = reqText(b, 'type', 40);
    if (!isChannelType(type)) fail(422, 'Validation failed', [{ field: 'type', message: 'unknown channel type' }]);
    const name = reqText(b, 'name', 120);
    const provider = typeof b.provider === 'string' && b.provider ? b.provider : 'console';
    const config = (b.config ?? {}) as Record<string, unknown>;
    if (channelByName(name)) fail(409, 'A channel with that name already exists');
    const info = db
      .prepare('INSERT INTO channels (type, name, provider, config, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(type, name, provider, JSON.stringify(config), b.enabled === false ? 0 : 1, nowIso(now()));
    res.status(201).json({ channel: mapChannel(db.prepare('SELECT * FROM channels WHERE id = ?').get(info.lastInsertRowid) as ChannelRow) });
  });

  app.patch('/api/channels/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as ChannelRow | undefined) : undefined;
    if (!row) fail(404, 'Channel not found');
    const b = body(req);
    if (typeof b.enabled === 'boolean') db.prepare('UPDATE channels SET enabled = ? WHERE id = ?').run(b.enabled ? 1 : 0, id);
    if (typeof b.provider === 'string') db.prepare('UPDATE channels SET provider = ? WHERE id = ?').run(b.provider, id);
    if (b.config && typeof b.config === 'object') db.prepare('UPDATE channels SET config = ? WHERE id = ?').run(JSON.stringify(b.config), id);
    res.json({ channel: mapChannel(db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as ChannelRow) });
  });

  // ── Templates ──────────────────────────────────────────────────────
  const insertTemplate = (key: string, version: number, b: Record<string, unknown>): TemplateRow => {
    const channelType = reqText(b, 'channel_type', 40);
    if (!isChannelType(channelType)) fail(422, 'Validation failed', [{ field: 'channel_type', message: 'unknown channel type' }]);
    const bodyText = reqText(b, 'body', 20000);
    const subject = typeof b.subject === 'string' ? b.subject : null;
    const locale = typeof b.locale === 'string' && b.locale ? b.locale : 'en';
    const info = db
      .prepare('INSERT INTO templates (key, version, channel_type, locale, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(key, version, channelType, locale, subject, bodyText, nowIso(now()));
    return db.prepare('SELECT * FROM templates WHERE id = ?').get(info.lastInsertRowid) as TemplateRow;
  };

  app.get('/api/templates', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT * FROM templates t
         WHERE t.version = (SELECT MAX(version) FROM templates x WHERE x.key = t.key)
         ORDER BY t.key`,
      )
      .all() as TemplateRow[];
    res.json({ templates: rows.map(mapTemplate) });
  });

  app.get('/api/templates/:key', (req, res) => {
    const row = latestTemplate(db, req.params.key as string);
    if (!row) fail(404, 'Template not found');
    res.json({ template: mapTemplate(row) });
  });

  app.post('/api/templates', (req, res) => {
    const b = body(req);
    const key = reqText(b, 'key', 120);
    if (latestTemplate(db, key)) fail(409, 'Template already exists — POST a new version instead');
    res.status(201).json({ template: mapTemplate(insertTemplate(key, 1, b)) });
  });

  app.post('/api/templates/:key/versions', (req, res) => {
    const key = req.params.key as string;
    const cur = latestTemplate(db, key);
    if (!cur) fail(404, 'Template not found');
    res.status(201).json({ template: mapTemplate(insertTemplate(key, cur.version + 1, body(req))) });
  });

  app.post('/api/templates/:key/preview', (req, res) => {
    const row = latestTemplate(db, req.params.key as string);
    if (!row) fail(404, 'Template not found');
    const variables = (body(req).variables ?? {}) as Record<string, unknown>;
    res.json({ rendered: renderTemplate(row, variables) });
  });

  // ── Messages ───────────────────────────────────────────────────────
  /**
   * Subject access / portability: everything this service holds about one
   * person. See server/export.ts for what that includes.
   */
  app.get('/api/export', (req, res) => {
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, subject, nowIso(now())));
  });

  // Paged: one row per message ever sent, the fastest-growing table here.
  app.get('/api/messages', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset } = pageParams(q);
    const filtered = typeof q.status === 'string';
    const where = filtered ? 'WHERE status = ?' : '';
    const params = filtered ? [q.status] : [];
    const rows = db
      .prepare(`SELECT * FROM messages ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as MessageRow[];
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM messages ${where}`).get(...params) as { n: number };
    res.json({ messages: rows.map(mapMessage), total: n, limit, offset });
  });

  app.get('/api/messages/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined) : undefined;
    if (!row) fail(404, 'Message not found');
    const events = db.prepare('SELECT type, meta, created_at FROM message_events WHERE message_id = ? ORDER BY id').all(row.id);
    res.json({ message: mapMessage(row), events });
  });

  app.post('/api/messages/:id/retry', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined) : undefined;
    if (!row) fail(404, 'Message not found');
    // Retry is for a message that did NOT arrive. Re-queueing one that did
    // means the recipient gets a second copy of the same invoice mail or SMS —
    // exactly the duplicate the tick serialisation in server/queue.ts exists
    // to prevent, one click away through a route that never looked at the
    // status. A sent message is terminal: to send something again, send it.
    if (row.status === 'sent') fail(409, 'This message was already delivered — send a new one instead');
    db.prepare(
      `UPDATE messages SET status = 'queued', attempts = 0, last_error = NULL, next_attempt_at = ?, updated_at = ? WHERE id = ?`,
    ).run(nowIso(now()), nowIso(now()), row.id);
    res.json({ ok: true });
  });

  app.post('/api/tick', async (_req, res) => {
    // People first: what they are owed by mail is queued here and drained below.
    // Drained whatever became of that — an invoice mail does not wait for push.
    let failure: unknown = null;
    const notify = await notifyTick(db, notifyDeps, now()).catch((err: unknown) => {
      failure = err;
      return null;
    });
    const queue = await tick(db, resolve, now(), opts.retentionDays ?? 0, { egress: opts.egress, resolveHost: opts.resolveHost });
    if (failure !== null) throw failure;
    res.json({ ...queue, notify });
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
