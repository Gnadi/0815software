import { randomBytes } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { INSTANCE_STATUSES, isTriggerType, type InstanceDetail, type InstanceSummary } from '../shared/types.js';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  nowIso,
  SERVICE_HEADER,
  sessionCookie,
  requireAuth,
  type AuthConfig,
  type SeamFetch,
} from './auth.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { MIGRATIONS } from './db.js';
import { exportSubject } from './export.js';
import { pruneEnded } from './retention.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  allowedTransitions,
  currentDefinition,
  deriveCurrentStep,
  deriveStatus,
  instanceEvents,
  mapDefinition,
  mapEvent,
  validateDefinition,
  type InstanceRow,
  type WorkflowDefRow,
  type WorkflowEventRow,
} from './workflows.js';
import { advanceInstance, cancelInstance, ingestEvent, startInstance } from './events.js';
import { findHookTrigger, hookDigest, newHookSecret } from './hooks.js';
import { runSchedules } from './scheduler.js';
import { dispatch, mapDelivery, mapWebhook, type DeliveryRow, type FetchLike, type WebhookRow } from './webhooks.js';
import { OPEN_EGRESS, type EgressPolicy, type ResolveHost } from './egress.js';
import type { WorkflowDefinitionBody } from '../shared/types.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  now?: () => number;
  fetchImpl?: FetchLike;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Which outbound webhook targets are allowed; index.ts passes the real one. */
  egress?: EgressPolicy;
  /** Injectable DNS resolution for the egress check (tests). */
  resolveHost?: ResolveHost;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** RETENTION_DAYS; 0 (default) keeps everything. */
  retentionDays?: number;
}

function idParam(req: Request, name = 'id'): number | null {
  const raw = req.params[name] as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

/** How a freshly minted hook secret is handed out — once, in this response. */
function hookOf(secret: string): { hook_token: string; hook_path: string } {
  return { hook_token: secret, hook_path: `/api/hooks/${secret}` };
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createApp({ db, auth, now = Date.now, fetchImpl, identityFetch, egress = OPEN_EGRESS, resolveHost, hardening, logRequests, retentionDays = 0 }: AppOptions): express.Express {
  const app = express();
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  app.use(
    requestTelemetry({
      service: 'ps-02',
      log: logRequests === true,
      // The inbound hook's path segment IS the service token: logging it
      // would hand the token to anyone who can read logs or scrape metrics.
      redactPath: (path) => path.replace(/^\/api\/hooks\/[^/]+/, '/api/hooks/:token'),
    }),
  );
  app.use(express.json({ limit: '256kb' }));

  const summarize = (row: InstanceRow, events: WorkflowEventRow[] = instanceEvents(db, row.id)): InstanceSummary => {
    return {
      id: row.id,
      workflow_key: row.workflow_key,
      workflow_version: row.workflow_version,
      idempotency_key: row.idempotency_key,
      created_at: row.created_at,
      current_step: deriveCurrentStep(events),
      status: deriveStatus(events),
    };
  };

  const detail = (row: InstanceRow): InstanceDetail => {
    const events = instanceEvents(db, row.id);
    const status = deriveStatus(events);
    const currentStep = deriveCurrentStep(events);
    const defRow = db
      .prepare('SELECT * FROM workflow_definitions WHERE key = ? AND version = ?')
      .get(row.workflow_key, row.workflow_version) as WorkflowDefRow | undefined;
    const def = defRow ? (JSON.parse(defRow.definition) as WorkflowDefinitionBody) : null;
    return {
      ...summarize(row, events),
      input: JSON.parse(row.input) as Record<string, unknown>,
      events: events.map(mapEvent),
      allowed_transitions: def ? allowedTransitions(def, currentStep, status) : [],
    };
  };

  // ── Public routes ──────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [
    {
      name: 'workflow_dead_deliveries',
      help: 'Webhook deliveries that exhausted their retries.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status = 'dead'").get() as { n: number }).n,
    },
    {
      name: 'workflow_due_deliveries',
      help: 'Webhook deliveries waiting to be dispatched or retried.',
      value: () => (db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending', 'failed')").get() as { n: number }).n,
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
    res.type('text/plain').send(renderMetrics('ps-02', gauges));
  });

  app.post('/api/login', (req, res) => {
    const b = body(req);
    if (!checkCredentials(auth, b.username, b.password)) fail(401, 'Invalid username or password');
    // Session expiry uses the wall clock; the injected `now` is the domain
    // clock (scheduling, backoff), independent of session lifetime.
    const token = createToken(auth);
    res.setHeader('Set-Cookie', sessionCookie(auth, token));
    res.json({ token });
  });

  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  /** A machine caller granted `scope`, or the matching 401/403. */
  const requireMachine = (req: Request, scope: string): void => {
    const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
    if (!admission.ok) fail(admission.status, admission.error);
  };

  // Event ingestion — a caller granted `events`.
  app.post('/api/events', (req, res) => {
    requireMachine(req, 'events');
    const b = body(req);
    const type = reqText(b, 'type', 120);
    const payload = (b.payload ?? {}) as Record<string, unknown>;
    const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
    res.json(ingestEvent(db, { type, payload, idempotencyKey, now: now() }));
  });

  // ── Subscriptions a service makes for itself ───────────────────────
  // A caller granted `subscribe` (MOD-18 for its event-triggered agents)
  // registers where events of one type go, with a secret it chose and keeps,
  // and sees and removes only its own. The delivery is the same as an
  // admin's webhook: queued, signed, retried, and refused into private
  // address space unless EGRESS_ALLOW_HOSTS names the host.
  const MIN_SUBSCRIPTION_SECRET = 32;
  const subscriber = (req: Request): string => {
    const admission = admitService(auth, req.headers[SERVICE_HEADER], 'subscribe');
    if (!admission.ok) fail(admission.status, admission.error);
    return admission.caller.id;
  };

  app.get('/api/subscriptions', (req, res) => {
    const owner = subscriber(req);
    const rows = db.prepare('SELECT * FROM webhooks WHERE owner = ? ORDER BY id').all(owner) as WebhookRow[];
    res.json({ subscriptions: rows.map(mapWebhook) });
  });

  app.post('/api/subscriptions', (req, res) => {
    const owner = subscriber(req);
    const b = body(req);
    const eventType = reqText(b, 'event_type', 120);
    const url = reqText(b, 'url', 500);
    // The caller verifies deliveries with it, so it must be one worth the name;
    // a short or missing one would make every delivery forgeable.
    const secret = typeof b.secret === 'string' ? b.secret : '';
    if (secret.length < MIN_SUBSCRIPTION_SECRET) fail(422, 'Validation failed', [{ field: 'secret', message: `must be at least ${MIN_SUBSCRIPTION_SECRET} characters` }]);
    try {
      new URL(url);
    } catch {
      fail(422, 'Validation failed', [{ field: 'url', message: 'must be an absolute URL' }]);
    }
    // The same (caller, type, address) again takes the new secret: a caller
    // that lost its own record can make itself whole without a duplicate.
    const existing = db.prepare('SELECT id FROM webhooks WHERE owner = ? AND event_type = ? AND url = ?').get(owner, eventType, url) as { id: number } | undefined;
    let id: number;
    if (existing) {
      db.prepare('UPDATE webhooks SET secret = ?, active = 1 WHERE id = ?').run(secret, existing.id);
      id = existing.id;
    } else {
      id = Number(
        db
          .prepare('INSERT INTO webhooks (event_type, url, secret, active, owner, created_at) VALUES (?, ?, ?, 1, ?, ?)')
          .run(eventType, url, secret, owner, nowIso(now())).lastInsertRowid,
      );
    }
    const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRow;
    res.status(existing ? 200 : 201).json({ subscription: mapWebhook(row) });
  });

  app.delete('/api/subscriptions/:id', (req, res) => {
    const owner = subscriber(req);
    const id = idParam(req);
    // Another caller's looks like none at all.
    if (!id || !db.prepare('SELECT 1 FROM webhooks WHERE id = ? AND owner = ?').get(id, owner)) fail(404, 'Subscription not found');
    db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // Inbound webhook receiver — the path segment is ONE webhook trigger's own
  // secret (server/hooks.ts), and it starts that trigger's workflow and
  // nothing else: no event fan-out, no outbound deliveries. A machine token
  // is not a hook secret and is not accepted here. Unknown and disabled look
  // the same (404), so a guess learns nothing about which triggers exist.
  app.post('/api/hooks/:token', (req, res) => {
    const trigger = findHookTrigger(db, String(req.params.token ?? ''));
    if (!trigger || trigger.enabled !== 1) fail(404, 'Hook not found');
    const b = body(req);
    const payload = (b.payload ?? {}) as Record<string, unknown>;
    const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
    const defRow = currentDefinition(db, trigger.workflow_key);
    // A workflow switched off is a configuration state, as on /api/events:
    // the sender is told nothing ran, not that its request was wrong.
    if (!defRow || defRow.enabled !== 1) {
      res.status(202).json({ matched: 0, instance_ids: [], enqueued: 0, skipped: 1, replayed: 0 });
      return;
    }
    const started = startInstance(db, {
      key: trigger.workflow_key,
      input: payload,
      idempotencyKey,
      triggerId: trigger.id,
      now: now(),
    });
    res.status(202).json({
      matched: 1,
      instance_ids: [started.instance.id],
      enqueued: 0,
      skipped: 0,
      replayed: started.created ? 0 : 1,
    });
  });

  // ── Admin gate ─────────────────────────────────────────────────────
  // One machine exception: the stack's ticker drives `/api/tick` with a token
  // granted `tick`. Presenting a token commits the request to it — a wrong one
  // is refused here, not retried as an admin.
  const adminGate = requireAuth(auth, { fetch: identityFetch });
  app.use('/api', (req, res, next) => {
    const scope = req.method === 'POST' && req.path === '/tick' ? 'tick' : req.method === 'GET' && req.path === '/export' ? 'export' : null;
    if (scope !== null && req.headers[SERVICE_HEADER] !== undefined) {
      requireMachine(req, scope);
      next();
      return;
    }
    adminGate(req, res, next);
  });

  // ── Workflows ──────────────────────────────────────────────────────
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

  app.get('/api/workflows', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT * FROM workflow_definitions w
         WHERE w.version = (SELECT MAX(version) FROM workflow_definitions x WHERE x.key = w.key)
         ORDER BY w.key`,
      )
      .all() as WorkflowDefRow[];
    res.json({ workflows: rows.map(mapDefinition) });
  });

  app.get('/api/workflows/:key', (req, res) => {
    const row = currentDefinition(db, req.params.key as string);
    if (!row) fail(404, 'Workflow not found');
    res.json({ workflow: mapDefinition(row) });
  });

  app.post('/api/workflows', (req, res) => {
    const b = body(req);
    const key = reqText(b, 'key', 120);
    const name = reqText(b, 'name', 200);
    const def = validateDefinition(b.definition);
    if (currentDefinition(db, key)) fail(409, 'Workflow already exists — POST a new version instead');
    const enabled = b.enabled === false ? 0 : 1;
    const info = db
      .prepare(
        `INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at)
         VALUES (?, 1, ?, ?, ?, ?)`,
      )
      .run(key, name, JSON.stringify(def), enabled, nowIso(now()));
    const row = db.prepare('SELECT * FROM workflow_definitions WHERE id = ?').get(info.lastInsertRowid) as WorkflowDefRow;
    res.status(201).json({ workflow: mapDefinition(row) });
  });

  app.post('/api/workflows/:key/versions', (req, res) => {
    const key = req.params.key as string;
    const b = body(req);
    const cur = currentDefinition(db, key);
    if (!cur) fail(404, 'Workflow not found');
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : cur.name;
    const def = validateDefinition(b.definition);
    const enabled = b.enabled === false ? 0 : 1;
    const info = db
      .prepare(
        `INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(key, cur.version + 1, name, JSON.stringify(def), enabled, nowIso(now()));
    const row = db.prepare('SELECT * FROM workflow_definitions WHERE id = ?').get(info.lastInsertRowid) as WorkflowDefRow;
    res.status(201).json({ workflow: mapDefinition(row) });
  });

  app.post('/api/workflows/:key/run', (req, res) => {
    const key = req.params.key as string;
    const b = body(req);
    const input = (b.input ?? {}) as Record<string, unknown>;
    const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
    const started = startInstance(db, { key, input, idempotencyKey, now: now() });
    res.status(started.created ? 201 : 200).json({ instance: detail(started.instance) });
  });

  // ── Triggers ───────────────────────────────────────────────────────
  app.get('/api/triggers', (_req, res) => {
    const rows = db.prepare('SELECT * FROM triggers ORDER BY id').all() as {
      id: number;
      workflow_key: string;
      type: string;
      config: string;
      enabled: number;
      last_run_at: string | null;
      created_at: string;
    }[];
    res.json({
      triggers: rows.map((r) => ({
        id: r.id,
        workflow_key: r.workflow_key,
        type: r.type,
        config: JSON.parse(r.config),
        enabled: r.enabled === 1,
        last_run_at: r.last_run_at,
        created_at: r.created_at,
      })),
    });
  });

  app.post('/api/triggers', (req, res) => {
    const b = body(req);
    const workflowKey = reqText(b, 'workflow_key', 120);
    const type = reqText(b, 'type', 40);
    if (!isTriggerType(type)) fail(422, 'Validation failed', [{ field: 'type', message: 'unknown trigger type' }]);
    if (!currentDefinition(db, workflowKey)) fail(404, 'Workflow not found');
    const config = (b.config ?? {}) as Record<string, unknown>;
    // A webhook trigger is born with its own inbound secret. The plaintext is
    // in this response and nowhere else — only its digest is stored.
    const hookSecret = type === 'webhook' ? newHookSecret() : null;
    const info = db
      .prepare(
        `INSERT INTO triggers (workflow_key, type, config, enabled, created_at, hook_secret_hash) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workflowKey,
        type,
        JSON.stringify(config),
        b.enabled === false ? 0 : 1,
        nowIso(now()),
        hookSecret === null ? null : hookDigest(hookSecret),
      );
    const triggerId = Number(info.lastInsertRowid);
    res.status(201).json(hookSecret === null ? { trigger_id: triggerId } : { trigger_id: triggerId, ...hookOf(hookSecret) });
  });

  // Rotate a webhook trigger's inbound secret: the old URL stops working at
  // once, the new one is shown in this response only.
  app.post('/api/triggers/:id/hook-secret', (req, res) => {
    const id = idParam(req);
    const row = id
      ? (db.prepare('SELECT id, type FROM triggers WHERE id = ?').get(id) as { id: number; type: string } | undefined)
      : undefined;
    if (!row) fail(404, 'Trigger not found');
    if (row.type !== 'webhook') fail(422, 'Only webhook triggers have a hook secret');
    const hookSecret = newHookSecret();
    db.prepare('UPDATE triggers SET hook_secret_hash = ? WHERE id = ?').run(hookDigest(hookSecret), row.id);
    res.json({ trigger_id: row.id, ...hookOf(hookSecret) });
  });

  app.patch('/api/triggers/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) : undefined;
    if (!row) fail(404, 'Trigger not found');
    const b = body(req);
    if (typeof b.enabled === 'boolean') {
      db.prepare('UPDATE triggers SET enabled = ? WHERE id = ?').run(b.enabled ? 1 : 0, id);
    }
    if (b.config && typeof b.config === 'object') {
      db.prepare('UPDATE triggers SET config = ? WHERE id = ?').run(JSON.stringify(b.config), id);
    }
    res.json({ ok: true });
  });

  // Fire a manual trigger on demand: starts its workflow with the given input.
  app.post('/api/triggers/:id/fire', (req, res) => {
    const id = idParam(req);
    const row = id
      ? (db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) as
          | { id: number; workflow_key: string; type: string; enabled: number }
          | undefined)
      : undefined;
    if (!row) fail(404, 'Trigger not found');
    if (row.type !== 'manual') fail(422, 'Only manual triggers can be fired directly');
    if (row.enabled !== 1) fail(422, 'Trigger is disabled');
    const b = body(req);
    const input = (b.input ?? {}) as Record<string, unknown>;
    const idempotencyKey = typeof b.idempotency_key === 'string' ? b.idempotency_key : null;
    const started = startInstance(db, { key: row.workflow_key, input, idempotencyKey, triggerId: row.id, now: now() });
    res.status(started.created ? 201 : 200).json({ instance: detail(started.instance) });
  });

  // ── Instances ──────────────────────────────────────────────────────
  // Paged, with status derived in SQL by the same rule as `deriveStatus`
  // (any `completed` event wins, then any `failed`): filtering a page in JS
  // would make `total` and every later page wrong. The page's events are read
  // in one query and folded per instance, not one query per row.
  app.get('/api/instances', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset } = pageParams(q);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (typeof q.workflow === 'string') {
      clauses.push('workflow_key = ?');
      params.push(q.workflow);
    }
    if (q.status !== undefined) {
      if (typeof q.status !== 'string' || !(INSTANCE_STATUSES as readonly string[]).includes(q.status)) {
        fail(422, 'Validation failed', [{ field: 'status', message: `must be one of ${INSTANCE_STATUSES.join(', ')}` }]);
      }
      clauses.push('status = ?');
      params.push(q.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const derived = `SELECT i.*, CASE
        WHEN EXISTS (SELECT 1 FROM workflow_events e WHERE e.instance_id = i.id AND e.type = 'completed') THEN 'completed'
        WHEN EXISTS (SELECT 1 FROM workflow_events e WHERE e.instance_id = i.id AND e.type = 'failed') THEN 'failed'
        ELSE 'running' END AS status
      FROM workflow_instances i`;
    const rows = db
      .prepare(`SELECT * FROM (${derived}) ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as InstanceRow[];
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM (${derived}) ${where}`).get(...params) as { n: number };
    const events = new Map<number, WorkflowEventRow[]>();
    if (rows.length > 0) {
      const all = db
        .prepare(
          `SELECT * FROM workflow_events WHERE instance_id IN (SELECT value FROM json_each(?))
           ORDER BY instance_id, created_at, id`,
        )
        .all(JSON.stringify(rows.map((r) => r.id))) as WorkflowEventRow[];
      for (const e of all) {
        const list = events.get(e.instance_id) ?? [];
        list.push(e);
        events.set(e.instance_id, list);
      }
    }
    res.json({ instances: rows.map((row) => summarize(row, events.get(row.id) ?? [])), total: n, limit, offset });
  });

  app.get('/api/instances/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM workflow_instances WHERE id = ?').get(id) as InstanceRow | undefined) : undefined;
    if (!row) fail(404, 'Instance not found');
    res.json({ instance: detail(row) });
  });

  /**
   * Erase one ended instance with its events: its input is whatever the caller
   * put there, people included. A running one is refused — ending it is the
   * workflow's business, not a side effect of tidying up.
   */
  app.delete('/api/instances/:id', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM workflow_instances WHERE id = ?').get(id) as InstanceRow | undefined) : undefined;
    if (!row) fail(404, 'Instance not found');
    if (detail(row).status === 'running') fail(409, 'The instance is still running');
    db.prepare('DELETE FROM workflow_instances WHERE id = ?').run(row.id);
    res.json({ ok: true });
  });

  app.post('/api/instances/:id/advance', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM workflow_instances WHERE id = ?').get(id) as InstanceRow | undefined) : undefined;
    if (!row) fail(404, 'Instance not found');
    const toStep = reqText(body(req), 'to_step', 120);
    advanceInstance(db, row, toStep, now());
    res.json({ instance: detail(row) });
  });

  /**
   * End a running instance that will not end by itself — waiting for a step
   * nobody will take. The history keeps it as failed, with the reason and the
   * person; this service has one admin account, so the person is named in the body.
   */
  app.post('/api/instances/:id/cancel', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM workflow_instances WHERE id = ?').get(id) as InstanceRow | undefined) : undefined;
    if (!row) fail(404, 'Instance not found');
    cancelInstance(db, row, reqText(body(req), 'reason', 500), reqText(body(req), 'by', 120), now());
    res.json({ instance: detail(row) });
  });

  // ── Webhooks & deliveries ──────────────────────────────────────────
  app.get('/api/webhooks', (_req, res) => {
    const rows = db.prepare('SELECT * FROM webhooks ORDER BY id').all() as WebhookRow[];
    res.json({ webhooks: rows.map(mapWebhook) });
  });

  app.post('/api/webhooks', (req, res) => {
    const b = body(req);
    const eventType = reqText(b, 'event_type', 120);
    const url = reqText(b, 'url', 500);
    const secret = typeof b.secret === 'string' && b.secret ? b.secret : randomBytes(16).toString('hex');
    const info = db
      .prepare('INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES (?, ?, ?, 1, ?)')
      .run(eventType, url, secret, nowIso(now()));
    const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(info.lastInsertRowid) as WebhookRow;
    res.status(201).json({ webhook: mapWebhook(row), secret });
  });

  app.delete('/api/webhooks/:id', (req, res) => {
    const id = idParam(req);
    if (!id || !db.prepare('SELECT 1 FROM webhooks WHERE id = ?').get(id)) fail(404, 'Webhook not found');
    db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // Paged: one row per attempt to reach a subscriber, so it grows with every
  // event the engine fans out.
  app.get('/api/deliveries', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset } = pageParams(q);
    const filtered = typeof q.status === 'string';
    const where = filtered ? 'WHERE status = ?' : '';
    const params = filtered ? [q.status] : [];
    const rows = db
      .prepare(`SELECT * FROM webhook_deliveries ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as DeliveryRow[];
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries ${where}`).get(...params) as { n: number };
    res.json({ deliveries: rows.map(mapDelivery), total: n, limit, offset });
  });

  app.post('/api/deliveries/:id/retry', (req, res) => {
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as DeliveryRow | undefined) : undefined;
    if (!row) fail(404, 'Delivery not found');
    // Retry is for a delivery that did NOT arrive. Re-queueing one that did
    // posts the same event to the subscriber a second time, which for a
    // subscriber that acts on it — bills something, ships something — is the
    // duplicate this service otherwise works hard to avoid. There is no way
    // back from a second POST, so it takes a refusal rather than a warning.
    if (row.status === 'delivered') fail(409, 'This delivery already succeeded — it cannot be retried');
    db.prepare(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, last_error = NULL,
         next_attempt_at = ?, updated_at = ? WHERE id = ?`,
    ).run(nowIso(now()), nowIso(now()), row.id);
    res.json({ ok: true });
  });

  // ── Tick: drive scheduler + dispatcher once ────────────────────────
  app.post('/api/tick', async (_req, res) => {
    const scheduled = runSchedules(db, now());
    const dispatched = await dispatch(db, fetchImpl, now(), { egress, resolveHost });
    res.json({ scheduled, ...dispatched, pruned: pruneEnded(db, retentionDays, now()) });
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
