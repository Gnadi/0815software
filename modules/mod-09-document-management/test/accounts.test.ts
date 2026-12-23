import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import type { Express } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { disableDemoAccounts, ensureFirstAdmin } from '../server/accounts.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';

const session = { secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database;
let app: Express;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mod09-accounts-'));
  db = openDb(':memory:');
  await seed(db, dir);
  app = createApp({ db, session, storageDir: dir, maxUploadBytes: 1024 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const signIn = (username: string, password: string) => request(app).post('/api/login').send({ username, password });
const cookieOf = async (username: string, password: string): Promise<string> => {
  const res = await signIn(username, password);
  expect(res.status).toBe(200);
  return res.headers['set-cookie']![0]!.split(';')[0]!;
};
const idOf = (username: string): number => (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;

describe('an administrator takes access away', () => {
  it('disabling ends the sessions at once and refuses the next sign-in, exactly like a wrong password', async () => {
    const admin = await cookieOf('admin', 'demo-admin');
    const mara = await cookieOf('mara', 'demo-mara');
    const res = await request(app).put(`/api/users/${idOf('mara')}`).set('Cookie', admin).send({ disabled: true });
    expect(res.status).toBe(200);
    expect(res.body.user.disabled_at).toBeTruthy();
    expect((await request(app).get('/api/me').set('Cookie', mara)).status).toBe(401);
    const refused = await signIn('mara', 'demo-mara');
    const wrong = await signIn('theo', 'nope');
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual(wrong.body);

    // Enabled again: the password works, the old session does not.
    await request(app).put(`/api/users/${idOf('mara')}`).set('Cookie', admin).send({ disabled: false }).expect(200);
    expect((await request(app).get('/api/me').set('Cookie', mara)).status).toBe(401);
    await cookieOf('mara', 'demo-mara');
  });

  it('protects the last active administrator, from everyone', async () => {
    const admin = await cookieOf('admin', 'demo-admin');
    for (const change of [{ disabled: true }, { role: 'member' }]) {
      expect((await request(app).put(`/api/users/${idOf('admin')}`).set('Cookie', admin).send(change)).status).toBe(409);
    }
    await request(app).put(`/api/users/${idOf('theo')}`).set('Cookie', admin).send({ role: 'admin' }).expect(200);
    await request(app).put(`/api/users/${idOf('admin')}`).set('Cookie', admin).send({ role: 'member' }).expect(200);
  });

  it('sets a new password, which ends every session of the old one', async () => {
    const admin = await cookieOf('admin', 'demo-admin');
    const iris = await cookieOf('iris', 'demo-iris');
    expect((await request(app).post(`/api/users/${idOf('iris')}/password`).set('Cookie', admin).send({ password: 'short' })).status).toBe(422);
    await request(app).post(`/api/users/${idOf('iris')}/password`).set('Cookie', admin).send({ password: 'a-new-password' }).expect(200);
    expect((await request(app).get('/api/me').set('Cookie', iris)).status).toBe(401);
    expect((await signIn('iris', 'demo-iris')).status).toBe(401);
    await cookieOf('iris', 'a-new-password');
  });

  it('is for administrators, and every change names who made it', async () => {
    const mara = await cookieOf('mara', 'demo-mara');
    expect((await request(app).put(`/api/users/${idOf('theo')}`).set('Cookie', mara).send({ disabled: true })).status).toBe(403);
    expect((await request(app).post(`/api/users/${idOf('theo')}/password`).set('Cookie', mara).send({ password: 'long-enough' })).status).toBe(403);
    const admin = await cookieOf('admin', 'demo-admin');
    await request(app).put(`/api/users/${idOf('theo')}`).set('Cookie', admin).send({ disabled: true, role: 'admin' }).expect(200);
    const events = db.prepare('SELECT kind, detail, actor_id FROM user_events WHERE user_id = ? ORDER BY id').all(idOf('theo'));
    expect(events).toEqual([
      { kind: 'role_changed', detail: 'member → admin', actor_id: idOf('admin') },
      { kind: 'disabled', detail: '', actor_id: idOf('admin') },
    ]);
  });

  it('a disabled person cannot be given a matter', async () => {
    const admin = await cookieOf('admin', 'demo-admin');
    await request(app).put(`/api/users/${idOf('iris')}`).set('Cookie', admin).send({ disabled: true }).expect(200);
    const matter = (db.prepare('SELECT id FROM matters ORDER BY id').get() as { id: number }).id;
    expect((await request(app).post(`/api/matters/${matter}/members`).set('Cookie', admin).send({ user_id: idOf('iris'), role: 'viewer' })).status).toBe(422);
  });
});

describe('production without example data', () => {
  it('closes every example account that still has its published password, and hands over to ADMIN_PASSWORD', async () => {
    // Mara has made her account her own.
    const mara = await cookieOf('mara', 'demo-mara');
    await request(app).post('/api/me/password').set('Cookie', mara).send({ currentPassword: 'demo-mara', newPassword: 'my-own-password' }).expect(200);

    expect(await disableDemoAccounts(db)).toEqual(['admin', 'theo', 'iris']);
    for (const name of ['admin', 'theo', 'iris']) expect((await signIn(name, `demo-${name}`)).status).toBe(401);
    await cookieOf('mara', 'my-own-password');

    expect(await ensureFirstAdmin(db, { username: 'admin', password: 'from-the-env' }, true)).toBe(true);
    const admin = await cookieOf('admin', 'from-the-env');
    expect((await request(app).get('/api/me').set('Cookie', admin)).body.user.role).toBe('admin');
    // Only once: the variable is not a second password later on.
    expect(await ensureFirstAdmin(db, { username: 'admin', password: 'changed-later' }, true)).toBe(false);
    expect((await signIn('admin', 'changed-later')).status).toBe(401);
  });

  it('an empty database gets the administrator from the environment, or refuses to start', async () => {
    const empty = openDb(':memory:');
    await expect(ensureFirstAdmin(empty, null, true)).rejects.toThrow('ADMIN_PASSWORD');
    expect(await ensureFirstAdmin(empty, null, false)).toBe(false);
    expect(await ensureFirstAdmin(empty, { username: 'boss', password: 'from-the-env' }, true)).toBe(true);
    expect(empty.prepare('SELECT username, role FROM users').all()).toEqual([{ username: 'boss', role: 'admin' }]);
  });

  it('the sign-in screen names example accounts only where they were loaded', async () => {
    expect((await request(app).get('/api/auth-mode')).body).toEqual({ demoAccounts: false });
    const demo = createApp({ db, session, storageDir: dir, maxUploadBytes: 1024, demoAccounts: true });
    expect((await request(demo).get('/api/auth-mode')).body).toEqual({ demoAccounts: true });
  });
});
