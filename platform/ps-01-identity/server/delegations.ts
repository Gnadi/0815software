import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { userPermissions, type UserRow } from './identity.js';
import type { Permission } from '../shared/types.js';

/**
 * Delegations: a person's standing permission for one service to act for them
 * in named modules while they are not there — an AI agent's run at 7:30
 * (docs/AI-AGENTS-PLAN.md § 8). The modules' MCP servers accept one like a
 * key and ask here, before each use, who it stands for and what that person
 * holds NOW: a delegation never carries a level of its own, so a person who
 * lost a role, or left, takes every delegation down with them at once.
 *
 * A token is `dlg.<id>.<secret>`, shown once. Only `hmac('delegation.' + id +
 * '.' + secret)` is stored, under the session secret, in a domain of its own
 * so no other token kind can be presented as one.
 *
 * Who may issue: a service granted `delegation` (MOD-18), for a person of the
 * organization, and only it revokes or lists what it issued.
 */

export const DELEGATION_FORMAT = /^dlg\.([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/;
const MODULE_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MAX_MODULES = 40;

interface DelegationRow {
  id: string;
  org_id: number;
  user_id: number;
  caller: string;
  modules: string;
  label: string;
  mac: string;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  last_used_at: string | null;
}

export interface Delegation {
  id: string;
  email: string;
  modules: string[];
  label: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

function mac(secret: string, id: string, tokenSecret: string): string {
  return createHmac('sha256', secret).update(`delegation.${id}.${tokenSecret}`).digest('hex');
}

const iso = (ms: number) => new Date(ms).toISOString();

export function delegationSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegations (
      id            TEXT    PRIMARY KEY,
      org_id        INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      caller        TEXT    NOT NULL,
      modules       TEXT    NOT NULL,
      label         TEXT    NOT NULL,
      mac           TEXT    NOT NULL,
      created_at    TEXT    NOT NULL,
      revoked_at    TEXT,
      revoked_by    TEXT,
      last_used_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delegations_user ON delegations(user_id);
  `);
}

function view(db: Database.Database, row: DelegationRow): Delegation {
  const user = db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id) as { email: string } | undefined;
  return {
    id: row.id,
    email: user?.email ?? '',
    modules: JSON.parse(row.modules) as string[],
    label: row.label,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
  };
}

export class DelegationError extends Error {
  constructor(
    readonly status: 404 | 422,
    message: string,
    readonly details?: { field: string; message: string }[],
  ) {
    super(message);
  }
}

export function issueDelegation(
  db: Database.Database,
  secret: string,
  input: { orgId: number; email: unknown; modules: unknown; label: unknown; caller: string },
  now = Date.now(),
): { delegation: Delegation; token: string } {
  const errors: { field: string; message: string }[] = [];
  const modules = input.modules;
  if (!Array.isArray(modules) || modules.length === 0 || modules.length > MAX_MODULES || !modules.every((m) => typeof m === 'string' && MODULE_SLUG.test(m))) {
    errors.push({ field: 'modules', message: `must list 1 to ${MAX_MODULES} module slugs` });
  }
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 200) : '';
  if (label === '') errors.push({ field: 'label', message: 'says what the delegation is for' });
  if (typeof input.email !== 'string' || input.email.trim() === '') errors.push({ field: 'email', message: 'is required' });
  if (errors.length) throw new DelegationError(422, 'Validation failed', errors);
  const user = db
    .prepare("SELECT * FROM users WHERE org_id = ? AND lower(email) = lower(?) AND status = 'active'")
    .get(input.orgId, (input.email as string).trim()) as UserRow | undefined;
  // The same answer for "no such person" and "not active": nothing to learn here.
  if (!user) throw new DelegationError(404, 'No active person with that email in this organization');
  const id = randomBytes(12).toString('hex');
  const tokenSecret = randomBytes(32).toString('base64url');
  db.prepare(
    'INSERT INTO delegations (id, org_id, user_id, caller, modules, label, mac, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.orgId, user.id, input.caller, JSON.stringify([...new Set(modules as string[])].sort()), label, mac(secret, id, tokenSecret), iso(now));
  return { delegation: view(db, db.prepare('SELECT * FROM delegations WHERE id = ?').get(id) as DelegationRow), token: `dlg.${id}.${tokenSecret}` };
}

/** Only the service that issued it; revoking twice is not an error. */
export function revokeDelegation(db: Database.Database, id: string, caller: string, now = Date.now()): Delegation {
  const row = db.prepare('SELECT * FROM delegations WHERE id = ? AND caller = ?').get(id, caller) as DelegationRow | undefined;
  if (!row) throw new DelegationError(404, 'Delegation not found');
  db.prepare('UPDATE delegations SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL').run(iso(now), caller, id);
  return view(db, db.prepare('SELECT * FROM delegations WHERE id = ?').get(id) as DelegationRow);
}

export function listDelegations(db: Database.Database, orgId: number, filter: { caller?: string; userId?: number }): Delegation[] {
  const rows = db
    .prepare(
      `SELECT * FROM delegations WHERE org_id = ? ${filter.caller ? 'AND caller = ?' : ''} ${filter.userId ? 'AND user_id = ?' : ''} ORDER BY created_at DESC, id`,
    )
    .all(orgId, ...(filter.caller ? [filter.caller] : []), ...(filter.userId ? [filter.userId] : [])) as DelegationRow[];
  return rows.map((r) => view(db, r));
}

export type DelegationVerdict =
  | { valid: false }
  | { valid: true; id: string; email: string; org_slug: string; permissions: Permission[] };

/**
 * Who a delegation stands for in `module`, and what they hold there now.
 * Invalid — and nothing more said — when the token is not one, was revoked,
 * does not name the module, or its person is no longer active.
 */
export function verifyDelegation(db: Database.Database, secret: string, token: unknown, module: unknown, now = Date.now()): DelegationVerdict {
  if (typeof token !== 'string' || typeof module !== 'string') return { valid: false };
  const match = DELEGATION_FORMAT.exec(token);
  if (!match) return { valid: false };
  const row = db.prepare('SELECT * FROM delegations WHERE id = ?').get(match[1]) as DelegationRow | undefined;
  if (!row || row.revoked_at !== null) return { valid: false };
  const expected = Buffer.from(row.mac);
  const actual = Buffer.from(mac(secret, match[1]!, match[2]!));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { valid: false };
  if (!(JSON.parse(row.modules) as string[]).includes(module)) return { valid: false };
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id) as UserRow | undefined;
  if (!user || user.status !== 'active') return { valid: false };
  const org = db.prepare("SELECT slug FROM organizations WHERE id = ? AND status = 'active'").get(row.org_id) as { slug: string } | undefined;
  if (!org) return { valid: false };
  // At most once a minute: a run calls many tools.
  if (row.last_used_at === null || now - Date.parse(row.last_used_at) >= 60_000) {
    db.prepare('UPDATE delegations SET last_used_at = ? WHERE id = ?').run(iso(now), row.id);
  }
  return { valid: true, id: row.id, email: user.email, org_slug: org.slug, permissions: userPermissions(db, user.id) };
}
