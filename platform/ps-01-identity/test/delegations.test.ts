import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { serviceCaller } from '../server/callers.js';

/**
 * Delegations (server/delegations.ts, docs/AI-AGENTS-PLAN.md § 8): a person's
 * standing permission for MOD-18 to act for them in named modules. What it
 * must guarantee: only the granted service issues one, it names modules and
 * nothing else, it carries no level of its own — the person's level now — and
 * it ends with a revoke or with the person.
 */

let db: Database.Database;
let app: Express;
let owner: string;

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  app = createApp({
    db,
    session: { secret: 's', ttlHours: 1, secureCookie: false },
    callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['delegation']), serviceCaller('mod-03-inventory-management', 'stock-token', ['directory'])],
  });
  owner = (await request(app).post('/api/login').send({ org_slug: 'acme', email: 'owner@acme.test', password: 'demo-owner' })).body.token;
});

const issue = (over: Record<string, unknown> = {}, token = 'agents-token') =>
  request(app)
    .post('/api/delegations')
    .set('X-Service-Token', token)
    .send({ org_slug: 'acme', email: 'member@acme.test', modules: ['inventory-management', 'crm-lite'], label: 'Agent 4: Morgenüberblick', ...over });

const verify = (token: string, module: string) => request(app).post('/api/delegations/verify').send({ token, module });

describe('delegations', () => {
  it('only a service granted `delegation` issues one', async () => {
    expect((await request(app).post('/api/delegations').send({})).status).toBe(401);
    expect((await issue({}, 'stock-token')).status).toBe(403);
    expect((await request(app).post('/api/delegations').set('Authorization', `Bearer ${owner}`).send({})).status).toBe(401);
  });

  it('is shown once and stored as a MAC only', async () => {
    const res = await issue();
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^dlg\.[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/);
    expect(res.body.delegation).toMatchObject({ email: 'member@acme.test', modules: ['crm-lite', 'inventory-management'], revoked_at: null });
    const stored = JSON.stringify(db.prepare('SELECT * FROM delegations').all());
    expect(stored).not.toContain(res.body.token.split('.')[2]);
  });

  it('stands for the person in the named modules, with what they hold now', async () => {
    const { token } = (await issue()).body;
    const ok = await verify(token, 'inventory-management');
    expect(ok.body).toMatchObject({ valid: true, email: 'member@acme.test', org_slug: 'acme' });
    expect(ok.body.permissions).not.toContain('module:inventory-management:edit');

    // A role granted later counts at once: a delegation has no level of its own.
    const role = await request(app).post('/api/roles').set('Authorization', `Bearer ${owner}`).send({ key: 'stock', name: 'Stock', permissions: ['module:inventory-management:edit'] });
    const member = (await request(app).get('/api/users').set('Authorization', `Bearer ${owner}`)).body.users.find((u: { email: string }) => u.email === 'member@acme.test');
    await request(app).post(`/api/users/${member.id}/roles`).set('Authorization', `Bearer ${owner}`).send({ role_id: role.body.role.id });
    expect((await verify(token, 'inventory-management')).body.permissions).toContain('module:inventory-management:edit');

    // A module it does not name, a tampered token, garbage: invalid and nothing more.
    expect((await verify(token, 'invoice-billing')).body).toEqual({ valid: false });
    expect((await verify(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`, 'inventory-management')).body).toEqual({ valid: false });
    expect((await verify('psk_nope', 'inventory-management')).body).toEqual({ valid: false });
  });

  it('ends with a revoke by its issuer, or with the person', async () => {
    const first = (await issue()).body;
    expect((await request(app).post(`/api/delegations/${first.delegation.id}/revoke`).set('X-Service-Token', 'stock-token')).status).toBe(403);
    expect((await request(app).post(`/api/delegations/${first.delegation.id}/revoke`).set('X-Service-Token', 'agents-token')).status).toBe(200);
    expect((await verify(first.token, 'crm-lite')).body).toEqual({ valid: false });

    const second = (await issue()).body;
    const member = (await request(app).get('/api/users').set('Authorization', `Bearer ${owner}`)).body.users.find((u: { email: string }) => u.email === 'member@acme.test');
    await request(app).patch(`/api/users/${member.id}`).set('Authorization', `Bearer ${owner}`).send({ status: 'disabled' }).expect(200);
    expect((await verify(second.token, 'crm-lite')).body).toEqual({ valid: false });
    // And none is issued for someone who is not active.
    expect((await issue()).status).toBe(404);
  });

  it('refuses what is not a delegation, and lists only its issuer’s', async () => {
    expect((await issue({ modules: [] })).status).toBe(422);
    expect((await issue({ modules: ['Not A Slug'] })).status).toBe(422);
    expect((await issue({ label: ' ' })).status).toBe(422);
    expect((await issue({ org_slug: 'nope' })).status).toBe(404);
    await issue();
    const listed = await request(app).get('/api/delegations?org_slug=acme').set('X-Service-Token', 'agents-token').expect(200);
    expect(listed.body.delegations).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toMatch(/"mac"|dlg\./);
  });
});
