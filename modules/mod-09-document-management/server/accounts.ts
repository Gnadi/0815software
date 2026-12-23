import type Database from 'better-sqlite3';
import type { GlobalRole, UserProfile, UserRef } from '../shared/types.js';
import { hashPassword, verifyPassword } from './auth.js';
import { DomainError } from './docs.js';
import { DEMO_LOGINS } from './seed.js';

/**
 * The accounts themselves: creating the first administrator, and what an
 * administrator does to other people's accounts afterwards — disable, change
 * the role, set a new password. This module signs its own users in (no PS-01),
 * so nothing outside it can take someone's access away.
 *
 * An account is DISABLED, never deleted: versions, legal holds and disposals
 * name the person who made them, and that history has to stay readable. A
 * disabled account cannot sign in, its sessions are over at once, and it is
 * told nothing any more. Its matter roles stay, so enabling it again restores
 * exactly what it had — an owner who wants them gone removes the member.
 *
 * `user_events` keeps who did what to which account.
 */

export type AccountEventKind = 'created' | 'disabled' | 'enabled' | 'role_changed' | 'password_set';

function record(db: Database.Database, userId: number, kind: AccountEventKind, detail: string, actorId: number | null, at: string): void {
  db.prepare('INSERT INTO user_events (user_id, kind, detail, actor_id, at) VALUES (?, ?, ?, ?, ?)').run(userId, kind, detail, actorId, at);
}

const ADMIN_COUNT = "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL";

function activeAdmins(db: Database.Database): number {
  return (db.prepare(ADMIN_COUNT).get() as { n: number }).n;
}

export function listAccounts(db: Database.Database): UserRef[] {
  return db.prepare('SELECT id, username, name, role, disabled_at FROM users ORDER BY disabled_at IS NOT NULL, name').all() as UserRef[];
}

export function profileById(db: Database.Database, id: number): UserProfile & { disabled_at: string | null } {
  return db.prepare('SELECT id, username, name, role, created_at, disabled_at FROM users WHERE id = ?').get(id) as UserProfile & { disabled_at: string | null };
}

export function createAccount(
  db: Database.Database,
  input: { username: string; name: string; role: GlobalRole; passwordHash: string },
  actorId: number | null,
  at = new Date().toISOString(),
): number {
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(input.username)) {
    throw new DomainError(422, 'Validation failed', [{ field: 'username', message: `Username "${input.username}" is already taken` }]);
  }
  return db.transaction(() => {
    const id = Number(
      db
        .prepare('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(input.username, input.name, input.role, input.passwordHash, at).lastInsertRowid,
    );
    record(db, id, 'created', input.role, actorId, at);
    return id;
  })();
}

export interface AccountChange {
  role?: GlobalRole;
  disabled?: boolean;
  name?: string;
}

/**
 * Change someone's role, name, or whether they may sign in. The last active
 * administrator can be neither demoted nor disabled — by anyone, themselves
 * included: nobody could undo it, and every matter would be without an admin.
 */
export function updateAccount(db: Database.Database, id: number, change: AccountChange, actorId: number, at = new Date().toISOString()): void {
  db.transaction(() => {
    const user = db.prepare('SELECT id, name, role, disabled_at FROM users WHERE id = ?').get(id) as
      | { id: number; name: string; role: GlobalRole; disabled_at: string | null }
      | undefined;
    if (!user) throw new DomainError(404, 'User not found');
    const losesAdmin =
      user.role === 'admin' && user.disabled_at === null && (change.disabled === true || (change.role !== undefined && change.role !== 'admin'));
    if (losesAdmin && activeAdmins(db) <= 1) {
      throw new DomainError(409, 'This is the last active administrator — make someone else an administrator first');
    }
    if (change.name !== undefined && change.name !== user.name) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(change.name, id);
    if (change.role !== undefined && change.role !== user.role) {
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(change.role, id);
      record(db, id, 'role_changed', `${user.role} → ${change.role}`, actorId, at);
    }
    if (change.disabled === true && user.disabled_at === null) {
      // The token version moves on too, so no session of before works again
      // after the account is enabled once more.
      db.prepare('UPDATE users SET disabled_at = ?, token_version = token_version + 1 WHERE id = ?').run(at, id);
      record(db, id, 'disabled', '', actorId, at);
    } else if (change.disabled === false && user.disabled_at !== null) {
      db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(id);
      record(db, id, 'enabled', '', actorId, at);
    }
  })();
}

/** An administrator sets a new password; every session of the old one ends. */
export function setAccountPassword(db: Database.Database, id: number, passwordHash: string, actorId: number | null, at = new Date().toISOString()): void {
  db.transaction(() => {
    const changed = db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(passwordHash, id).changes;
    if (changed === 0) throw new DomainError(404, 'User not found');
    record(db, id, 'password_set', '', actorId, at);
  })();
}

/**
 * Accounts of the example data that still open with the password this public
 * repository prints are disabled. Runs in production without DEMO_DATA: an
 * installation from before example data was opt-in has them, one of them an
 * administrator of every matter. An account whose password was changed is
 * somebody's by now and stays.
 */
export async function disableDemoAccounts(db: Database.Database, at = new Date().toISOString()): Promise<string[]> {
  const closed: string[] = [];
  for (const { username, password } of DEMO_LOGINS) {
    const user = db.prepare('SELECT id, password_hash FROM users WHERE username = ? AND disabled_at IS NULL').get(username) as
      | { id: number; password_hash: string }
      | undefined;
    if (!user || !(await verifyPassword(password, user.password_hash))) continue;
    db.transaction(() => {
      db.prepare('UPDATE users SET disabled_at = ?, token_version = token_version + 1 WHERE id = ?').run(at, user.id);
      record(db, user.id, 'disabled', 'published demo password', null, at);
    })();
    closed.push(username);
  }
  return closed;
}

/**
 * Someone must be able to sign in and create the others: with no active
 * administrator, ADMIN_USERNAME / ADMIN_PASSWORD become one. Read only then —
 * later changes to the variables change nobody's password. Without them
 * production refuses to start rather than serve an application nobody can open.
 */
export async function ensureFirstAdmin(
  db: Database.Database,
  first: { username: string; password: string } | null,
  production: boolean,
  at = new Date().toISOString(),
): Promise<boolean> {
  if (activeAdmins(db) > 0) return false;
  if (!first) {
    if (!production) return false;
    throw new Error('refusing to start in production with no administrator — set ADMIN_PASSWORD (deploy/provision.mjs writes it), or DEMO_DATA=true for a public demo');
  }
  const passwordHash = await hashPassword(first.password);
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(first.username) as { id: number } | undefined;
  if (existing) {
    // The name is taken by an account that was closed or demoted (the demo
    // `admin`, typically): it becomes the administrator, with the new password.
    db.transaction(() => {
      db.prepare("UPDATE users SET role = 'admin', disabled_at = NULL, password_hash = ?, token_version = token_version + 1 WHERE id = ?").run(passwordHash, existing.id);
      record(db, existing.id, 'password_set', 'first administrator from the environment', null, at);
    })();
  } else {
    createAccount(db, { username: first.username, name: first.username, role: 'admin', passwordHash }, null, at);
  }
  return true;
}
