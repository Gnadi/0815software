import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { lockDemoCustomers, seed } from '../server/seed.js';

const dir = mkdtempSync(join(tmpdir(), 'mod01-demo-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const session = { secret: 'test-secret', ttlHours: 1, secureCookie: false };

describe('example customers in production', () => {
  it('are locked while their password is the published one, sessions included', async () => {
    const db = openDb(':memory:');
    await seed(db, dir);
    db.prepare('UPDATE customers SET password_hash = ? WHERE email = ?').run(await hashPassword('my-own-password'), 'l.steiner@example.at');
    const app = createApp({ db, session, documentsDir: dir });
    const signIn = (email: string, password: string) => request(app).post('/api/login').send({ email, password });
    const cookie = (await signIn('anna.berger@example.de', 'demo-anna')).headers['set-cookie']![0]!.split(';')[0]!;

    expect(await lockDemoCustomers(db)).toEqual(['anna.berger@example.de', 'j.devries@example.nl']);
    expect((await signIn('anna.berger@example.de', 'demo-anna')).status).toBe(401);
    expect((await signIn('anna.berger@example.de', 'locked')).status).toBe(401);
    expect((await request(app).get('/api/me').set('Cookie', cookie)).status).toBe(401);
    expect((await signIn('l.steiner@example.at', 'my-own-password')).status).toBe(200);
    expect(await lockDemoCustomers(db)).toEqual([]);
    // Ten password hashes, slow on purpose: a busy machine needs longer than the default 5 s.
  }, 20_000);

  it('are named by the sign-in screen only where they were loaded', async () => {
    const db = openDb(':memory:');
    expect((await request(createApp({ db, session, documentsDir: dir })).get('/api/auth-mode')).body).toEqual({ demoAccounts: false });
    expect((await request(createApp({ db, session, documentsDir: dir, demoAccounts: true })).get('/api/auth-mode')).body).toEqual({ demoAccounts: true });
  });
});
