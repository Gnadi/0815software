import type express from 'express';
import { appendOnly } from './append-only.js';
import type Database from 'better-sqlite3';
import type { AccessRule } from '@0815software/platform-clients';
import type { AuthConfig } from './auth.js';
import { actorOf } from './auth.js';
import type { PlatformHooks } from './platform.js';

/**
 * Which 0815 modules agents may use at all (docs/AI-AGENTS-PLAN.md § 8).
 *
 * The admin switches each module on deliberately — at set-up, one by one —
 * and can switch it off again. Nothing is on by default: a module someone
 * adds to the stack later is not suddenly readable by every agent. A module
 * that is off is neither offered (`/api/actions`) nor named in a run's
 * delegation, so PS-01 and the module itself refuse it too — switching off
 * takes effect at the next step of a running agent, not at its next run.
 *
 * Separate from the module's own MCP switch: that one decides whether AI
 * assistants (Claude, Copilot) reach the module at all; this one whether
 * MOD-18's agents do. Both must be on.
 */

export const AGENT_MODULE_ACCESS_RULES: readonly AccessRule[] = [
  { method: 'PUT', path: '/api/agent-modules/:slug', access: 'manage' },
];

export function agentModuleSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_modules (
      slug        TEXT PRIMARY KEY,
      enabled_by  TEXT NOT NULL,
      enabled_at  TEXT NOT NULL
    );
    -- Who switched which module on or off for agents, append-only.
    CREATE TABLE IF NOT EXISTS agent_module_history (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      at       TEXT NOT NULL,
      actor    TEXT NOT NULL,
      slug     TEXT NOT NULL,
      enabled  INTEGER NOT NULL
    );
  `);
  appendOnly(db, { agent_module_history: {} });
}

/** The slugs agents may use now — read fresh, so a switch-off counts at the next step. */
export function enabledAgentModules(db: Database.Database): Set<string> {
  agentModuleSchema(db);
  return new Set((db.prepare('SELECT slug FROM agent_modules').all() as { slug: string }[]).map((r) => r.slug));
}

export interface AgentModuleView {
  slug: string;
  label: string;
  enabled: boolean;
  enabled_by: string | null;
  enabled_at: string | null;
}

export function mountAgentModules(
  app: express.Express,
  { db, modules, auth, platform, changed }: { db: Database.Database; modules: readonly { slug: string; label: string }[]; auth: AuthConfig; platform: PlatformHooks; changed?: () => void },
): void {
  agentModuleSchema(db);
  const view = (): AgentModuleView[] => {
    const rows = new Map((db.prepare('SELECT * FROM agent_modules').all() as { slug: string; enabled_by: string; enabled_at: string }[]).map((r) => [r.slug, r]));
    return modules.map((m) => {
      const row = rows.get(m.slug);
      return { slug: m.slug, label: m.label, enabled: row !== undefined, enabled_by: row?.enabled_by ?? null, enabled_at: row?.enabled_at ?? null };
    });
  };

  // Everyone may see which modules agents can use: it explains a missing action.
  app.get('/api/agent-modules', (_req, res) => {
    res.json({ modules: view() });
  });

  app.put('/api/agent-modules/:slug', (req, res) => {
    const slug = String(req.params.slug);
    if (!modules.some((m) => m.slug === slug)) {
      res.status(404).json({ error: 'This stack runs no such module' });
      return;
    }
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(422).json({ error: 'Validation failed', details: [{ field: 'enabled', message: 'enabled must be true or false' }] });
      return;
    }
    const actor = actorOf(res, auth);
    const at = new Date().toISOString();
    const was = db.prepare('SELECT 1 FROM agent_modules WHERE slug = ?').get(slug) !== undefined;
    if (was !== enabled) {
      db.transaction(() => {
        if (enabled) db.prepare('INSERT INTO agent_modules (slug, enabled_by, enabled_at) VALUES (?, ?, ?)').run(slug, actor, at);
        else db.prepare('DELETE FROM agent_modules WHERE slug = ?').run(slug);
        db.prepare('INSERT INTO agent_module_history (at, actor, slug, enabled) VALUES (?, ?, ?, ?)').run(at, actor, slug, enabled ? 1 : 0);
      })();
      void platform.audit({ actor, action: enabled ? 'agents.module_enabled' : 'agents.module_disabled', resource: `module:${slug}` });
      changed?.();
    }
    res.json({ modules: view() });
  });
}
