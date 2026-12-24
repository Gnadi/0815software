import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { isProvider, type ChatMessage, type ProviderName, type Tier, type WireMessage } from '../shared/types.js';
import {
  admitService,
  checkCredentials,
  clearedCookie,
  createToken,
  nowIso,
  parseBearer,
  SERVICE_HEADER,
  sessionCookie,
  identityPrincipal,
  verifyIdentityToken,
  verifyToken,
  type AuthConfig,
  type SeamFetch,
  sessionCookieOf,
} from './auth.js';
import { DomainError, fail, pageParams, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  activeTemplate,
  mapPrompt,
  promptByKey,
  renderMessages,
  validateTemplate,
  type PromptRow,
  type PromptVersionRow,
} from './prompts.js';
import { runChat, type ChatConfig } from './chat.js';
import { EMBED_DIMS, EMBED_MODEL, embed, embedVendor, openaiEmbedProvider } from './embeddings.js';
import { deleteDocuments, ingestDocument, search } from './rag.js';
import { exportSubject } from './export.js';
import { eraseCompletion } from './retention.js';
import { MAX_STEPS_CAP, runAgent } from './agents.js';
import { generateImage, transcribe } from './media.js';
import { extract, readExtractRequest } from './extract.js';
import type { Schema } from './schema.js';
import { approxTokens, DEFAULT_PROVIDER_TIMEOUT_MS, timedFetch, type FetchLike } from './providers/index.js';
import { OPEN_EGRESS, type EgressPolicy, type ResolveHost } from './egress.js';
import {
  approveModel,
  createConnection,
  listChanges,
  listConnections,
  listModels,
  listTiers,
  runModelChat,
  syncEnvConnections,
  syncLocalModels,
  usage,
  updateConnection,
  testModel,
  updateModel,
  vendorModels,
  type ModelsContext,
} from './models.js';
import type { ServiceCaller } from './callers.js';

export interface AppOptions {
  db: Database.Database;
  auth: AuthConfig;
  now?: () => number;
  anthropicApiKey?: string | null;
  anthropicModel?: string;
  openaiApiKey?: string | null;
  openaiModel?: string;
  geminiApiKey?: string | null;
  geminiModel?: string;
  ollamaBaseUrl?: string | null;
  ollamaModel?: string;
  kimiApiKey?: string | null;
  kimiModel?: string;
  kimiBaseUrl?: string;
  /** PS-14 (LOCAL_MODELS_URL) and PS-04's token for it (PLATFORM_SERVICE_TOKEN). */
  localModelsUrl?: string | null;
  localModelsToken?: string | null;
  /** Handed back so index.ts can approve PS-14's installed models as they appear. */
  onModels?: (models: ModelsContext) => void;
  imageModel?: string;
  speechModel?: string;
  embedModel?: string;
  fetchImpl?: FetchLike;
  /** Injectable fetch for the identity-seam verification call (tests). */
  identityFetch?: SeamFetch;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** Encrypts connection keys (AI_ENCRYPTION_KEY). Defaults to the all-zero dev key. */
  encryptionKey?: Buffer;
  /** Where an admin-made connection may point. Defaults to unchecked (tests, dev). */
  egress?: EgressPolicy;
  /** Injectable DNS for the egress check (tests). */
  resolveHost?: ResolveHost;
  /** One vendor call's limit (PROVIDER_TIMEOUT_SECONDS). Default DEFAULT_PROVIDER_TIMEOUT_MS. */
  providerTimeoutMs?: number;
}

/** Up to three calls per vendor request: withRetry repeats a 429 or 5xx twice (retry-fetch.ts). */
const ATTEMPTS_PER_CALL = 3;
/** Backoff between those attempts, and the time to answer once the vendor has. */
const CALL_SLACK_MS = 15_000;

function idParam(req: Request): number | null {
  const raw = req.params.id as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}
function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createApp(opts: AppOptions): express.Express {
  const { db, auth, now = Date.now } = opts;
  const chatConfig: ChatConfig = {
    anthropicApiKey: opts.anthropicApiKey ?? null,
    anthropicModel: opts.anthropicModel ?? 'claude-sonnet-5-6',
    openaiApiKey: opts.openaiApiKey ?? null,
    openaiModel: opts.openaiModel ?? 'gpt-4o-mini',
    geminiApiKey: opts.geminiApiKey ?? null,
    geminiModel: opts.geminiModel ?? 'gemini-3.8-flash',
    ollamaBaseUrl: opts.ollamaBaseUrl ?? null,
    ollamaModel: opts.ollamaModel ?? 'llama3.1',
    kimiApiKey: opts.kimiApiKey ?? null,
    kimiModel: opts.kimiModel ?? 'moonshot-v1-8k',
    kimiBaseUrl: opts.kimiBaseUrl ?? 'https://api.moonshot.ai/v1',
    localModelsUrl: opts.localModelsUrl ?? null,
    localModelsToken: opts.localModelsToken ?? null,
    fetchImpl: opts.fetchImpl,
    providerTimeoutMs: opts.providerTimeoutMs,
  };
  const providerTimeoutMs = opts.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const providerFetch = opts.fetchImpl ?? timedFetch(providerTimeoutMs);
  /** Embeddings call the vendor once per text. */
  const textsIn = (req: Request) => (Array.isArray(req.body?.input) ? Math.max(1, req.body.input.length) : 1);

  /**
   * A route that waits on a model. REQUEST_TIMEOUT_MS (hardening.ts, 30 s by
   * default) closes an idle socket — and while a model thinks, the socket IS
   * idle. Without this, any completion longer than 30 s died as "fetch
   * failed" at the caller while the model was still writing, however high
   * PROVIDER_TIMEOUT_SECONDS was set. So these routes, and only these, wait
   * as long as their vendor calls may take; every other route keeps the
   * short limit that protects against slow clients.
   */
  const waitsOnModel = (calls: number | ((req: Request) => number)) => (req: Request, _res: Response, next: NextFunction) => {
    const limit = opts.hardening?.requestTimeoutMs ?? 0;
    const n = typeof calls === 'number' ? calls : calls(req);
    if (limit > 0) req.socket.setTimeout?.(Math.max(limit, n * (ATTEMPTS_PER_CALL * providerTimeoutMs + CALL_SLACK_MS)));
    next();
  };

  const models: ModelsContext = {
    db,
    chat: chatConfig,
    encryptionKey: opts.encryptionKey ?? Buffer.alloc(32),
    egress: opts.egress ?? OPEN_EGRESS,
    fetchImpl: opts.fetchImpl,
    resolveHost: opts.resolveHost,
    now,
  };
  syncEnvConnections(models);
  opts.onModels?.(models);

  const app = express();
  if (opts.hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (opts.hardening.trustProxy > 0) app.set('trust proxy', opts.hardening.trustProxy);
    app.use(hardeningMiddleware(opts.hardening));
  }
  app.use(requestTelemetry({ service: 'ps-04', log: opts.logRequests === true }));
  // A scanned document is megabytes, base64 a third more; only this route
  // takes that much, so the parser for it runs before the general one.
  app.use('/api/extract', express.json({ limit: '14mb' }));
  app.use(express.json({ limit: '512kb' }));

  // A caller is the admin (session), a PS-01 principal through the identity
  // seam, or a machine whose own token was granted the route's scope. A
  // presented service token decides the request on its own: a known caller
  // asking outside its grant gets 403, an unknown token 401 — never a retry as
  // somebody else. The admitted machine is `res.locals.caller`.
  const requireCaller =
    (scope: string) =>
    (req: Request, res: Response, next: NextFunction): void => {
      const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
      if (token && verifyToken(auth, token)) {
        res.locals.actor = auth.username;
        next();
        return;
      }
      if (req.headers[SERVICE_HEADER] !== undefined) {
        const admission = admitService(auth, req.headers[SERVICE_HEADER], scope);
        if (!admission.ok) {
          res.status(admission.status).json({ error: admission.error });
          return;
        }
        res.locals.caller = admission.caller;
        next();
        return;
      }
      if (token && auth.identityUrl) {
        const doFetch = opts.identityFetch ?? (globalThis.fetch as unknown as SeamFetch);
        void verifyIdentityToken(auth.identityUrl, auth.identityOrg, token, doFetch)
          .then((ok) => (ok ? next() : res.status(401).json({ error: 'Authentication required' })))
          .catch(() => res.status(401).json({ error: 'Authentication required' }));
        return;
      }
      res.status(401).json({ error: 'Authentication required' });
    };
  /**
   * Admin gate (prompt management). A local admin session, or — when the
   * identity seam is configured — a PS-01 principal holding `platform:admin`,
   * the same rule every other service's admin routes follow. `requireAuth`
   * alone knows only the local token, which left PS-01 admins locked out of
   * PS-04 while they could administer PS-02, PS-03, PS-05…
   */
  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
    if (token && verifyToken(auth, token)) {
      res.locals.actor = auth.username;
      next();
      return;
    }
    if (token && auth.identityUrl) {
      const doFetch = opts.identityFetch ?? (globalThis.fetch as unknown as SeamFetch);
      void identityPrincipal(auth.identityUrl, auth.identityOrg, token, doFetch)
        .then((actor) => {
          if (actor === null) {
            res.status(401).json({ error: 'Authentication required' });
            return;
          }
          res.locals.actor = actor;
          next();
        })
        .catch(() => res.status(401).json({ error: 'Authentication required' }));
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };

  // ── Public ─────────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const gauges: Gauge[] = [];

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
    res.type('text/plain').send(renderMetrics('ps-04', gauges));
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

  // ── Chat & embeddings (caller) ─────────────────────────────────────
  /** Who is calling, for the call log: the machine, and the person it says it acts for. */
  const callerOf = (res: Response, b: Record<string, unknown>): string => {
    const machine = (res.locals.caller as ServiceCaller | undefined)?.principal;
    const actor = typeof b.actor === 'string' && b.actor.trim() !== '' ? b.actor.trim().slice(0, 200) : null;
    if (machine) return actor ? `${machine} for ${actor}` : machine;
    return (res.locals.actor as string | undefined) ?? 'ps-01';
  };

  app.post('/api/chat/completions', waitsOnModel(1), requireCaller('chat'), async (req, res) => {
    const b = body(req);
    // Naming an approved model is the new way, and it never falls back. The
    // `provider` field keeps its old meaning for callers that predate it.
    if (b.model_id !== undefined || b.tier !== undefined) {
      res.json(await runModelChat(models, callerOf(res, b), b, { module: (res.locals.caller as ServiceCaller | undefined)?.id }));
      return;
    }
    const provider = typeof b.provider === 'string' && isProvider(b.provider) ? (b.provider as ProviderName) : undefined;
    const messages = Array.isArray(b.messages) ? (b.messages as ChatMessage[]) : undefined;
    const response = await runChat(db, chatConfig, {
      messages,
      promptKey: typeof b.prompt_key === 'string' ? b.prompt_key : undefined,
      variables: (b.variables ?? {}) as Record<string, unknown>,
      provider,
      model: typeof b.model === 'string' ? b.model : undefined,
      idempotencyKey: typeof b.idempotency_key === 'string' ? b.idempotency_key : null,
      personalData: b.personal_data === true,
      keepContent: b.keep_content !== false,
      caller: callerOf(res, b),
      now: now(),
    });
    res.json(response);
  });

  app.post('/api/embeddings', waitsOnModel(textsIn), requireCaller('embeddings'), async (req, res) => {
    const b = body(req);
    const input = Array.isArray(b.input) ? b.input : typeof b.input === 'string' ? [b.input] : null;
    if (!input || input.length === 0 || !input.every((s) => typeof s === 'string')) {
      fail(422, 'Validation failed', [{ field: 'input', message: 'must be a non-empty string or string array' }]);
    }
    const texts = input as string[];
    const promptTokens = texts.reduce((n, t) => n + approxTokens(t), 0);

    // A real vendor is used only when requested by name AND configured;
    // otherwise the deterministic local mock model produces the vectors.
    const wantsVendor = b.provider === 'openai' && opts.openaiApiKey;
    if (wantsVendor) {
      const provider = openaiEmbedProvider(opts.openaiApiKey!, opts.embedModel ?? 'text-embedding-3-small', providerFetch);
      const vectors: number[][] = [];
      for (const t of texts) vectors.push(await embedVendor(db, provider, t, now()));
      res.json({ model: provider.model, dims: vectors[0]?.length ?? 0, vectors, usage: { prompt_tokens: promptTokens, completion_tokens: 0 } });
      return;
    }

    const vectors = texts.map((t) => embed(db, t, now()));
    res.json({ model: EMBED_MODEL, dims: EMBED_DIMS, vectors, usage: { prompt_tokens: promptTokens, completion_tokens: 0 } });
  });

  // ── Model connections and approved models ──────────────────────────
  // Only the admin connects a vendor and approves a model; callers see the
  // approved, usable ones and nothing about keys.
  app.get('/api/models', requireCaller('chat'), (_req, res) => {
    res.json({ models: listModels(models, true) });
  });

  // The models of each class in the order a call by class tries them: a
  // module can say "this needs a large model, and none is set up" before it asks.
  app.get('/api/tiers', requireCaller('chat'), (_req, res) => {
    res.json({ tiers: listTiers(models) });
  });

  app.get('/api/usage', requireAdmin, (req, res) => {
    const raw = (req.query as Record<string, unknown>).month;
    if (raw !== undefined && !(typeof raw === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw))) {
      fail(422, 'Validation failed', [{ field: 'month', message: 'is a month like 2026-12' }]);
    }
    const month = (raw as string | undefined) ?? nowIso(now()).slice(0, 7);
    res.json({ month, usage: usage(db, month) });
  });

  app.get('/api/models/all', requireAdmin, (_req, res) => {
    res.json({ models: listModels(models, false) });
  });

  app.post('/api/models', requireAdmin, (req, res) => {
    res.status(201).json({ model: approveModel(models, res.locals.actor as string, body(req)) });
  });

  app.patch('/api/models/:id', requireAdmin, (req, res) => {
    const id = idParam(req);
    if (id === null) fail(404, 'Model not found');
    res.json({ model: updateModel(models, res.locals.actor as string, id, body(req)) });
  });

  app.post('/api/models/:id/test', waitsOnModel(1), requireAdmin, async (req, res) => {
    res.json(await testModel(models, res.locals.actor as string, Number(req.params.id)));
  });

  app.get('/api/connections', requireAdmin, (_req, res) => {
    res.json({ connections: listConnections(models) });
  });

  app.post('/api/connections', requireAdmin, async (req, res) => {
    res.status(201).json({ connection: await createConnection(models, res.locals.actor as string, body(req)) });
  });

  app.patch('/api/connections/:id', requireAdmin, async (req, res) => {
    const id = idParam(req);
    if (id === null) fail(404, 'Connection not found');
    res.json({ connection: await updateConnection(models, res.locals.actor as string, id, body(req)) });
  });

  // Approve what PS-14 installed since the last look, now rather than at the next round.
  app.post('/api/connections/local/sync', requireAdmin, async (_req, res) => {
    let added: number;
    try {
      added = await syncLocalModels(models);
    } catch (err) {
      fail(502, `The local models (PS-14) cannot be asked: ${(err as Error).message}`);
    }
    res.json({ added, models: listModels(models, false).filter((m) => m.kind === 'local') });
  });

  app.get('/api/connections/:id/models', requireAdmin, async (req, res) => {
    const id = idParam(req);
    if (id === null) fail(404, 'Connection not found');
    res.json({ models: await vendorModels(models, id) });
  });

  app.get('/api/model-changes', requireAdmin, (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    res.json(listChanges(db, limit, offset));
  });

  // ── Prompt management ──────────────────────────────────────────────
  app.get('/api/prompts', requireCaller('prompts'), (_req, res) => {
    const rows = db.prepare('SELECT * FROM prompts ORDER BY key').all() as PromptRow[];
    res.json({ prompts: rows.map((r) => mapPrompt(db, r)) });
  });

  app.get('/api/prompts/:key', requireCaller('prompts'), (req, res) => {
    const row = promptByKey(db, req.params.key as string);
    if (!row) fail(404, 'Prompt not found');
    const versions = db
      .prepare('SELECT version, template, notes, created_at FROM prompt_versions WHERE prompt_id = ? ORDER BY version')
      .all(row.id) as PromptVersionRow[];
    res.json({
      prompt: mapPrompt(db, row),
      version_details: versions.map((v) => ({
        version: v.version,
        template: JSON.parse(v.template),
        notes: v.notes,
        created_at: v.created_at,
      })),
    });
  });

  app.post('/api/prompts', requireAdmin, (req, res) => {
    const b = body(req);
    const key = reqText(b, 'key', 120);
    const name = reqText(b, 'name', 200);
    const template = validateTemplate(b.template);
    if (promptByKey(db, key)) fail(409, 'Prompt already exists — POST a new version instead');
    const created = db.transaction((): PromptRow => {
      const info = db
        .prepare('INSERT INTO prompts (key, name, active_version, created_at) VALUES (?, ?, 1, ?)')
        .run(key, name, nowIso(now()));
      const promptId = Number(info.lastInsertRowid);
      db.prepare('INSERT INTO prompt_versions (prompt_id, version, template, notes, created_at) VALUES (?, 1, ?, ?, ?)').run(
        promptId,
        JSON.stringify(template),
        typeof b.notes === 'string' ? b.notes : null,
        nowIso(now()),
      );
      return db.prepare('SELECT * FROM prompts WHERE id = ?').get(promptId) as PromptRow;
    })();
    res.status(201).json({ prompt: mapPrompt(db, created) });
  });

  app.post('/api/prompts/:key/versions', requireAdmin, (req, res) => {
    const prompt = promptByKey(db, req.params.key as string);
    if (!prompt) fail(404, 'Prompt not found');
    const b = body(req);
    const template = validateTemplate(b.template);
    const max = db.prepare('SELECT MAX(version) AS v FROM prompt_versions WHERE prompt_id = ?').get(prompt.id) as { v: number };
    const version = max.v + 1;
    db.prepare('INSERT INTO prompt_versions (prompt_id, version, template, notes, created_at) VALUES (?, ?, ?, ?, ?)').run(
      prompt.id,
      version,
      JSON.stringify(template),
      typeof b.notes === 'string' ? b.notes : null,
      nowIso(now()),
    );
    res.status(201).json({ version });
  });

  app.put('/api/prompts/:key/active', requireAdmin, (req, res) => {
    const prompt = promptByKey(db, req.params.key as string);
    if (!prompt) fail(404, 'Prompt not found');
    const version = Number(body(req).version);
    if (!Number.isInteger(version)) fail(422, 'Validation failed', [{ field: 'version', message: 'is required' }]);
    const exists = db.prepare('SELECT 1 FROM prompt_versions WHERE prompt_id = ? AND version = ?').get(prompt.id, version);
    if (!exists) fail(404, 'Version not found');
    db.prepare('UPDATE prompts SET active_version = ? WHERE id = ?').run(version, prompt.id);
    res.json({ ok: true, active_version: version });
  });

  app.post('/api/prompts/:key/render', requireCaller('prompts'), (req, res) => {
    const messages = renderMessages(activeTemplate(db, req.params.key as string), (body(req).variables ?? {}) as Record<string, unknown>);
    res.json({ messages });
  });

  // ── Completions log ────────────────────────────────────────────────
  // Paged: one row per model call. It used to stop at the newest 100 with no
  // way to reach older ones.
  /**
   * Subject access / portability: everything this service holds about one
   * person (server/export.ts). A caller granted `export` — the operator's own
   * token (deploy/export-subject.mjs), or the admin.
   */
  app.get('/api/export', requireCaller('export'), (req, res) => {
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, subject, nowIso(now())));
  });

  app.get('/api/completions', requireCaller('completions'), (req, res) => {
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const rows = db
      .prepare(
        `SELECT id, provider, model, prompt_key, prompt_tokens, completion_tokens, latency_ms, created_at
           FROM completions ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset);
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM completions').get() as { n: number };
    res.json({ completions: rows, total: n, limit, offset });
  });

  app.get('/api/completions/:id', requireCaller('completions'), (req, res) => {
    const id = idParam(req);
    const row = id ? db.prepare('SELECT * FROM completions WHERE id = ?').get(id) : undefined;
    if (!row) fail(404, 'Completion not found');
    res.json({ completion: row });
  });

  // Its text goes, before the retention would take it; that it was asked, and
  // what it cost, stays.
  app.delete('/api/completions/:id', requireCaller('completions'), (req, res) => {
    const id = idParam(req);
    if (!id || !eraseCompletion(db, id, now())) fail(404, 'Completion not found');
    res.status(204).end();
  });

  // ── RAG ────────────────────────────────────────────────────────────
  app.post('/api/rag/documents', requireCaller('rag'), (req, res) => {
    const b = body(req);
    const collection = reqText(b, 'collection', 120);
    const text = reqText(b, 'text', 20000);
    res.status(201).json({ id: ingestDocument(db, collection, text, now()) });
  });

  app.post('/api/rag/search', requireCaller('rag'), (req, res) => {
    const b = body(req);
    const collection = reqText(b, 'collection', 120);
    const query = reqText(b, 'query', 20000);
    const k = Number.isInteger(b.k) ? (b.k as number) : 3;
    res.json({ results: search(db, collection, query, k, now()) });
  });

  app.delete('/api/rag/documents/:id', requireCaller('rag'), (req, res) => {
    const id = idParam(req);
    if (!id || deleteDocuments(db, { id }) === 0) fail(404, 'Document not found');
    res.status(204).end();
  });

  app.delete('/api/rag/collections/:collection', requireCaller('rag'), (req, res) => {
    const deleted = deleteDocuments(db, { collection: req.params.collection as string });
    if (deleted === 0) fail(404, 'Collection not found');
    res.json({ deleted });
  });

  // ── Agents · images · speech ───────────────────────────────────────
  const mediaFetch = providerFetch;

  app.post('/api/agents/run', waitsOnModel(MAX_STEPS_CAP), requireCaller('agents'), async (req, res) => {
    const b = body(req);
    const provider = typeof b.provider === 'string' && isProvider(b.provider) ? (b.provider as ProviderName) : undefined;
    const run = await runAgent(db, chatConfig, {
      goal: typeof b.goal === 'string' ? b.goal : '',
      promptKey: typeof b.prompt_key === 'string' ? b.prompt_key : undefined,
      variables: (b.variables ?? {}) as Record<string, unknown>,
      provider,
      maxSteps: typeof b.max_steps === 'number' ? b.max_steps : undefined,
      now: now(),
    });
    res.json({ id: run.id, output: run.output, steps: run.steps });
  });

  app.post('/api/images/generate', waitsOnModel(1), requireCaller('images'), async (req, res) => {
    const prompt = reqText(body(req), 'prompt', 2000);
    const result = await generateImage(prompt, {
      openaiApiKey: opts.openaiApiKey ?? null,
      imageModel: opts.imageModel ?? 'gpt-image-1',
      fetchImpl: mediaFetch,
    });
    res.json(result);
  });

  app.post('/api/speech/transcribe', waitsOnModel(1), requireCaller('speech'), async (req, res) => {
    const b = body(req);
    // Accept a reference/URL or inline text stand-in for the audio.
    const ref = typeof b.audio_ref === 'string' ? b.audio_ref : typeof b.input === 'string' ? b.input : '';
    if (!ref) fail(422, 'audio_ref (or input) is required');
    const result = await transcribe(ref, {
      openaiApiKey: opts.openaiApiKey ?? null,
      speechModel: opts.speechModel ?? 'whisper-1',
      fetchImpl: mediaFetch,
    });
    res.json(result);
  });

  // ── Reading a document into fields ─────────────────────────────────
  app.post('/api/extract', waitsOnModel(1), requireCaller('extract'), async (req, res) => {
    const input = readExtractRequest(body(req));
    const caller = res.locals.caller as ServiceCaller | undefined;
    // A document's text stays out of the log, whoever asks: tokens, cost and
    // routing are kept for the budget and the admin, never what it said.
    const byClass = (tier: Tier, messages: WireMessage[], schema: Schema, personalData: boolean) =>
      runModelChat(models, callerOf(res, body(req)), { tier, messages, response_schema: schema, personal_data: personalData, temperature: 0, max_tokens: 4000 }, { module: caller?.id, keepContent: false });
    res.json(await extract({ chat: chatConfig, fetchImpl: opts.fetchImpl, byClass }, input));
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
    // The JSON parser's own refusals (too large, malformed) are the caller's
    // mistake and say so, rather than surfacing as a 500.
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'The request is too large' : 'The request body is not valid JSON' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
