import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyPassword } from '../server/auth.js';
import { configFromEnv } from '../server/config.js';
import { openDb } from '../server/db.js';
import { DEMO_EMAILS, ensureFirstOwner, initialData, seed } from '../server/seed.js';
/**
 * A customer's stack starts with its own organization and owner (OWNER_*,
 * written by deploy/provision.mjs), never with the demo tenants, whose
 * passwords every README prints. Production with neither refuses an empty
 * database: a stack nobody can sign in to is found at first start, and the
 * demo accounts are never what you get by leaving a variable out.
 */

const OWNER = { OWNER_ORG: 'blaustern', OWNER_EMAIL: 'Chefin@Blaustern.example', OWNER_PASSWORD: 'p'.repeat(32) };
const PROD = { NODE_ENV: 'production' };

afterEach(() => vi.restoreAllMocks());

function emails(db: ReturnType<typeof openDb>): string[] {
  return (db.prepare('SELECT email FROM users ORDER BY email').all() as { email: string }[]).map((r) => r.email);
}

describe('configuration', () => {
  it('takes all three OWNER_ values or none', () => {
    expect(configFromEnv({}).firstOwner).toBeNull();
    expect(configFromEnv(OWNER).firstOwner).toEqual({ org: 'blaustern', orgName: 'blaustern', email: 'chefin@blaustern.example', password: 'p'.repeat(32) });
    expect(() => configFromEnv({ OWNER_ORG: 'blaustern', OWNER_EMAIL: 'a@b.c' })).toThrow(/go together/);
    expect(() => configFromEnv({ ...OWNER, OWNER_ORG: 'Blau Stern' })).toThrow(/lowercase slug/);
    expect(() => configFromEnv({ ...OWNER, OWNER_EMAIL: 'nobody' })).toThrow(/not an email/);
    expect(() => configFromEnv({ ...OWNER, OWNER_PASSWORD: 'short' })).toThrow(/at least 16/);
  });

  it('loads demo data in development, and in production only when asked by name', () => {
    expect(configFromEnv({}).demoData).toBe(true);
    expect(configFromEnv({ DEMO_DATA: 'false' }).demoData).toBe(false);
    expect(configFromEnv(PROD).demoData).toBe(false);
    expect(configFromEnv({ ...PROD, DEMO_DATA: 'true' }).demoData).toBe(true);
    expect(() => configFromEnv({ DEMO_DATA: 'yes' })).toThrow(/true or false/);
  });
});

describe('the first start', () => {
  it('creates the organization and its owner, who can sign in, and no demo account', async () => {
    const db = openDb(':memory:');
    const config = configFromEnv({ ...PROD, ...OWNER });
    await initialData(db, { firstOwner: config.firstOwner, demoData: config.demoData, production: true });
    expect(emails(db)).toEqual(['chefin@blaustern.example']);
    const owner = db
      .prepare(
        `SELECT u.password_hash, r.key FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
         JOIN organizations o ON o.id = u.org_id WHERE o.slug = 'blaustern'`,
      )
      .get() as { password_hash: string; key: string };
    expect(owner.key).toBe('owner');
    expect(await verifyPassword('p'.repeat(32), owner.password_hash)).toBe(true);
  });

  it('never runs again once the organization exists — a changed password stays changed', async () => {
    const db = openDb(':memory:');
    const owner = configFromEnv(OWNER).firstOwner!;
    expect(await ensureFirstOwner(db, owner)).toBe(true);
    db.prepare("UPDATE users SET password_hash = 'changed'").run();
    expect(await ensureFirstOwner(db, { ...owner, password: 'q'.repeat(32) })).toBe(false);
    expect((db.prepare('SELECT password_hash FROM users').get() as { password_hash: string }).password_hash).toBe('changed');
  });

  it('refuses an empty production database with no owner and no demo data', async () => {
    const db = openDb(':memory:');
    await expect(initialData(db, { firstOwner: null, demoData: false, production: true })).rejects.toThrow(/refusing to start in production/);
    expect(emails(db)).toEqual([]);
  });

  it('adds the customer organization to a database that only holds the demo tenants, and says the demo accounts are live', async () => {
    const db = openDb(':memory:');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed(db);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await initialData(db, { firstOwner: configFromEnv(OWNER).firstOwner, demoData: false, production: true });
    expect(emails(db)).toContain('chefin@blaustern.example');
    expect(error.mock.calls.flat().join(' ')).toMatch(/4 demo account\(s\).*are active in this production database/);
  });

  it('keeps the demo tenants for a public demo that asks for them', async () => {
    const db = openDb(':memory:');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await initialData(db, { firstOwner: null, demoData: true, production: true });
    expect(emails(db).sort()).toEqual([...DEMO_EMAILS].sort());
  });
});
