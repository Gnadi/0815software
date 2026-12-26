import type Database from 'better-sqlite3';
import type { Organization, Permission, Role, User } from '../shared/types.js';

// ── Row shapes (as stored) ─────────────────────────────────────────────

export interface OrgRow {
  id: number;
  slug: string;
  name: string;
  status: string;
  mfa_required?: number;
  created_at: string;
}

export interface UserRow {
  id: number;
  org_id: number;
  email: string;
  name: string;
  password_hash: string;
  token_version: number;
  /** Epoch ms: when everything this person had open was last ended; null when never. */
  signed_out_at: number | null;
  status: string;
  created_at: string;
}

export interface RoleRow {
  id: number;
  org_id: number | null;
  key: string;
  name: string;
  is_system: number;
  created_at: string;
}

// ── Mappers (strip secrets, coerce types for the wire) ─────────────────

export function mapOrg(row: OrgRow): Organization {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status as Organization['status'],
    mfa_required: row.mfa_required === 1,
    created_at: row.created_at,
  };
}

export function mapUser(row: UserRow): User {
  return {
    id: row.id,
    org_id: row.org_id,
    email: row.email,
    name: row.name,
    status: row.status as User['status'],
    // Whether the person has a second factor — never the factor itself. An
    // administrator needs it to see who still signs in with a password alone.
    mfa_enabled: (row as { totp_enabled_at?: string | null }).totp_enabled_at != null,
    created_at: row.created_at,
  };
}

export function rolePermissions(db: Database.Database, roleId: number): Permission[] {
  const rows = db
    .prepare('SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission')
    .all(roleId) as { permission: string }[];
  return rows.map((r) => r.permission as Permission);
}

export function mapRole(db: Database.Database, row: RoleRow): Role {
  return {
    id: row.id,
    org_id: row.org_id,
    key: row.key,
    name: row.name,
    is_system: row.is_system === 1,
    permissions: rolePermissions(db, row.id),
  };
}

/** All roles a user holds, with their permissions. */
export function userRoles(db: Database.Database, userId: number): Role[] {
  const rows = db
    .prepare(
      `SELECT r.* FROM roles r
       JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = ?
       ORDER BY r.is_system DESC, r.key`,
    )
    .all(userId) as RoleRow[];
  return mapRoles(db, rows);
}

/**
 * Roles with their permissions in two queries, however many roles there are:
 * `mapRole` per row asked once per role, and every token verification and
 * role listing paid for it.
 */
export function mapRoles(db: Database.Database, rows: RoleRow[]): Role[] {
  if (rows.length === 0) return [];
  const perms = db
    .prepare(
      `SELECT role_id, permission FROM role_permissions
       WHERE role_id IN (SELECT value FROM json_each(?)) ORDER BY permission`,
    )
    .all(JSON.stringify(rows.map((r) => r.id))) as { role_id: number; permission: string }[];
  const byRole = new Map<number, Permission[]>();
  for (const p of perms) {
    const list = byRole.get(p.role_id) ?? [];
    list.push(p.permission as Permission);
    byRole.set(p.role_id, list);
  }
  return rows.map((row) => ({
    id: row.id,
    org_id: row.org_id,
    key: row.key,
    name: row.name,
    is_system: row.is_system === 1,
    permissions: byRole.get(row.id) ?? [],
  }));
}

/** The distinct permission set granted to a user across all their roles. */
export function userPermissions(db: Database.Database, userId: number): Permission[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT rp.permission FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
       WHERE ur.user_id = ?
       ORDER BY rp.permission`,
    )
    .all(userId) as { permission: string }[];
  return rows.map((r) => r.permission as Permission);
}

/** System roles (org_id NULL) plus the caller org's custom roles. */
export function listRoles(db: Database.Database, orgId: number): Role[] {
  const rows = db
    .prepare(
      `SELECT * FROM roles WHERE org_id IS NULL OR org_id = ?
       ORDER BY is_system DESC, key`,
    )
    .all(orgId) as RoleRow[];
  return mapRoles(db, rows);
}

/** A role usable by an org: either a system role or one the org owns. */
export function roleForOrg(db: Database.Database, roleId: number, orgId: number): RoleRow | undefined {
  return db
    .prepare('SELECT * FROM roles WHERE id = ? AND (org_id IS NULL OR org_id = ?)')
    .get(roleId, orgId) as RoleRow | undefined;
}
