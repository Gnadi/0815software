import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import type { OfferedTool, RunContext, ToolHost } from './runs.js';
import { enabledAgentModules } from './agent-modules.js';

/**
 * The 0815 modules as an agent's actions (docs/AI-AGENTS-PLAN.md § 5, § 8).
 *
 * MOD-18 is an MCP client like Claude or Copilot: it calls each module's own
 * `/mcp`, so the module decides what exists and enforces who may see what,
 * and the admin decides per module whether its server is on at all. It
 * arrives with a PS-01 **delegation** for the run's person and only the
 * modules the agent names — never a key of its own, never a service account.
 * Only modules the admin switched on for agents count (server/agent-modules.ts):
 * the others are not offered, not delegated and not called.
 * The module asks PS-01 on every call what that person holds now.
 *
 * An action is named `<module slug>.<tool>` (`inventory-management.stock_low`),
 * so the name says where it runs.
 */

/** A module this stack runs, as MOD-18 reaches it. */
export interface ModuleLink {
  /** The module's slug — its name at PS-01 (`module:<slug>:…`) and in action names. */
  slug: string;
  label: string;
  url: string;
}

/** The PS-01 half: delegations, issued and revoked by this module's service token. */
export interface Delegator {
  issue(input: { email: string; modules: string[]; label: string }): Promise<{ id: string; token: string }>;
  revoke(id: string): Promise<void>;
}

export interface CatalogueEntry {
  /** `<slug>.<tool>` */
  name: string;
  module: string;
  module_label: string;
  title: string;
  description: string;
  /** `write`: a run proposes it, a person approves (server/proposals.ts). Absent: reads. */
  access?: 'read' | 'write';
}

export const ACTION_NAME = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9_]+)$/;

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** A tool as a module's tools/list names it. */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** What a module's MCP endpoint answered, or why it did not. */
export class ModuleError extends Error {}

/**
 * How MOD-18 names itself to a module. The module logs the User-Agent as the
 * calling app (`mcp_calls.client`); left unset, Node's fetch sends "node", and
 * the module's call log could not tell an agent run from any other script.
 */
export const AGENT_CLIENT = 'MOD-18 AI agents';

/** An app connected to /mcp/stack, as the module's log should name it: the app first, MOD-18 as the way in. */
export function stackClient(app: string): string {
  const suffix = ' via MOD-18';
  // The module keeps 120 characters; cutting the app's name keeps "via MOD-18" visible.
  return `${app.slice(0, 120 - suffix.length)}${suffix}`;
}

export async function rpc(
  fetchImpl: FetchLike,
  link: ModuleLink,
  token: string,
  method: string,
  params: Record<string, unknown>,
  client: string = AGENT_CLIENT,
): Promise<Record<string, unknown>> {
  let response;
  try {
    response = await fetchImpl(`${link.url.replace(/\/$/, '')}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': client },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new ModuleError(`${link.label} is not reachable: ${(err as Error).message}`);
  }
  if (response.status === 404) throw new ModuleError(`${link.label} has its AI access switched off — the admin switches it on in the module`);
  if (response.status === 401) throw new ModuleError(`${link.label} did not accept the delegation — the person may have lost access there`);
  const body = (await response.json().catch(() => null)) as { result?: Record<string, unknown>; error?: { message?: string } } | null;
  if (!response.ok || !body) throw new ModuleError(`${link.label} answered ${response.status}`);
  if (body.error) throw new ModuleError(`${link.label}: ${body.error.message ?? 'error'}`);
  return body.result ?? {};
}

// ── The delegation an execution runs with ──────────────────────────────
// Kept encrypted under a key derived from SESSION_SECRET: the token reads
// whatever its person may read, and a database file or backup must not hand
// that out. The secret lives in the environment, never beside the database.
function storeKey(secret: string): Buffer {
  return createHash('sha256').update(`delegation-store.${secret}`).digest();
}

export function seal(text: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', storeKey(secret), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

export function unseal(sealed: string, secret: string): string | null {
  try {
    const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url')) as [Buffer, Buffer, Buffer];
    const decipher = createDecipheriv('aes-256-gcm', storeKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function connectorSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_delegations (
      execution_id   INTEGER PRIMARY KEY REFERENCES executions(id) ON DELETE CASCADE,
      delegation_id  TEXT    NOT NULL,
      person         TEXT    NOT NULL,
      modules        TEXT    NOT NULL,
      token          TEXT    NOT NULL,
      created_at     TEXT    NOT NULL
    );
  `);
}

export interface ConnectorOptions {
  db: Database.Database;
  modules: readonly ModuleLink[];
  delegator: Delegator;
  secret: string;
  fetch?: FetchLike;
  /** How long one person's list of actions is kept before asking the modules again. */
  catalogueMs?: number;
}

export interface Connectors extends ToolHost {
  /** Every action the person may give an agent now, across the modules that answer. */
  catalogue(person: string): Promise<{ actions: CatalogueEntry[]; problems: string[] }>;
  /** The modules this stack runs, switched on for agents or not. */
  readonly links: readonly ModuleLink[];
  /** Forget every cached list of actions: the admin switched a module on or off. */
  refresh(): void;
  /** Give up an execution's delegation (the person left, the agent is gone). */
  forget(executionId: number): Promise<void>;
}

export function createConnectors(opts: ConnectorOptions): Connectors {
  const { db, delegator, secret } = opts;
  const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const bySlug = new Map(opts.modules.map((m) => [m.slug, m]));
  const catalogueMs = opts.catalogueMs ?? 10 * 60_000;
  const cached = new Map<string, { at: number; value: Promise<{ actions: CatalogueEntry[]; problems: string[] }> }>();
  connectorSchema(db);

  const revokeQuietly = (id: string) => delegator.revoke(id).catch(() => undefined);

  /** The execution's delegation for exactly these modules; a changed set gets a new one and the old one ends. */
  async function delegationFor(run: RunContext, modules: string[]): Promise<string> {
    const wanted = JSON.stringify([...modules].sort());
    const row = db.prepare('SELECT * FROM execution_delegations WHERE execution_id = ?').get(run.executionId) as
      | { delegation_id: string; person: string; modules: string; token: string }
      | undefined;
    if (row && row.modules === wanted && row.person === run.person) {
      const token = unseal(row.token, secret);
      if (token) return token;
    }
    const issued = await delegator.issue({ email: run.person, modules: JSON.parse(wanted) as string[], label: `MOD-18 execution ${run.executionId}` });
    db.prepare(
      `INSERT INTO execution_delegations (execution_id, delegation_id, person, modules, token, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(execution_id) DO UPDATE SET delegation_id = excluded.delegation_id, person = excluded.person, modules = excluded.modules, token = excluded.token, created_at = excluded.created_at`,
    ).run(run.executionId, issued.id, run.person, wanted, seal(issued.token, secret), new Date().toISOString());
    if (row) void revokeQuietly(row.delegation_id);
    return issued.token;
  }

  /** The modules agents may use now — asked at every step, so switching off counts at once. */
  const usable = (): ModuleLink[] => {
    const on = enabledAgentModules(db);
    return opts.modules.filter((m) => on.has(m.slug));
  };

  function modulesOf(names: readonly string[]): string[] {
    const on = enabledAgentModules(db);
    return [...new Set(names.map((n) => ACTION_NAME.exec(n)?.[1]).filter((s): s is string => s !== undefined && bySlug.has(s) && on.has(s)))];
  }

  /** The token `tools()` settled for this execution — a call never widens or narrows it. */
  function storedToken(run: RunContext): string | null {
    const row = db.prepare('SELECT person, token FROM execution_delegations WHERE execution_id = ?').get(run.executionId) as { person: string; token: string } | undefined;
    return row && row.person === run.person ? unseal(row.token, secret) : null;
  }

  return {
    links: opts.modules,
    refresh() {
      cached.clear();
    },

    async catalogue(person) {
      const hit = cached.get(person);
      if (hit && Date.now() - hit.at < catalogueMs) return hit.value;
      const value = (async () => {
        const problems: string[] = [];
        const links = usable();
        if (links.length === 0) return { actions: [], problems };
        // A delegation for the list alone, ended as soon as it is read.
        let issued: { id: string; token: string };
        try {
          issued = await delegator.issue({ email: person, modules: links.map((m) => m.slug), label: 'MOD-18 list of actions' });
        } catch (err) {
          return { actions: [], problems: [msg(`PS-01 did not issue a delegation: ${(err as Error).message}`)] };
        }
        try {
          const lists = await Promise.all(
            links.map(async (link) => {
              try {
                const result = await rpc(fetchImpl, link, issued.token, 'tools/list', {});
                return ((result.tools ?? []) as McpTool[]).map<CatalogueEntry>((t) => ({
                  name: `${link.slug}.${t.name}`,
                  module: link.slug,
                  module_label: link.label,
                  title: t.title ?? t.name,
                  description: t.description ?? '',
                }));
              } catch (err) {
                problems.push((err as Error).message);
                return [];
              }
            }),
          );
          return { actions: lists.flat(), problems };
        } finally {
          // Awaited: a list token outliving its list is exactly what this avoids.
          await revokeQuietly(issued.id);
        }
      })();
      cached.set(person, { at: Date.now(), value });
      value.catch(() => cached.delete(person));
      return value;
    },

    async tools(run, names) {
      const modules = modulesOf(names);
      if (modules.length === 0) return [];
      const token = await delegationFor(run, modules);
      const offered: OfferedTool[] = [];
      for (const slug of modules) {
        const link = bySlug.get(slug)!;
        let listed: McpTool[];
        try {
          listed = ((await rpc(fetchImpl, link, token, 'tools/list', {})).tools ?? []) as McpTool[];
        } catch {
          // Left out: the runner tells the model, and the report says so.
          continue;
        }
        for (const t of listed) {
          const name = `${slug}.${t.name}`;
          // A tool the module does not mark read-only is proposed, never called (server/proposals.ts).
          if (names.includes(name))
            offered.push({ name, title: t.title ?? t.name, description: `${link.label}: ${t.description ?? t.title ?? t.name}`, input_schema: t.inputSchema ?? { type: 'object' }, access: t.annotations?.readOnlyHint === false ? 'write' : 'read' });
        }
      }
      return offered;
    },

    async call(run, name, args) {
      const match = ACTION_NAME.exec(name);
      const link = match ? bySlug.get(match[1]!) : undefined;
      if (!match || !link) throw new Error(`No module answers ${name}`);
      if (!enabledAgentModules(db).has(link.slug)) throw new Error(`${link.label} is not switched on for agents — the admin switches it on under “Modules for agents”`);
      const token = storedToken(run);
      if (!token) throw new Error('This run holds no delegation for the module');
      const result = await rpc(fetchImpl, link, token, 'tools/call', { name: match[2], arguments: args });
      const text = ((result.content ?? []) as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');
      if (result.isError === true) throw new Error(text || `${name} failed`);
      return { output: text };
    },

    async forget(executionId) {
      const row = db.prepare('SELECT delegation_id FROM execution_delegations WHERE execution_id = ?').get(executionId) as { delegation_id: string } | undefined;
      if (!row) return;
      db.prepare('DELETE FROM execution_delegations WHERE execution_id = ?').run(executionId);
      await revokeQuietly(row.delegation_id);
    },
  };
}
