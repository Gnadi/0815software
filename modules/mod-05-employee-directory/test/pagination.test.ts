import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * The directory and HR's change requests page with ?limit=&offset=
 * (server/paging.ts): default 50, max 200, total of every matching row, ties
 * broken by id. The manager picker stays whole.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let hr = '';
let app: Express;

// 130 people, all named alike in pairs (the tie the id breaks), every fifth
// offboarded; 90 change requests, every third one still pending.
beforeAll(() => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO departments (name, code, created_at) VALUES ('Ops', 'OPS', '2026-01-01')").run();
  const person = db.prepare(
    `INSERT INTO employees (name, email, job_title, department_id, start_date, status, offboarded_at, created_at)
     VALUES (?, ?, 'Clerk', 1, '2026-01-01', ?, ?, '2026-01-01')`,
  );
  for (let i = 1; i <= 130; i += 1) {
    const off = i % 5 === 0;
    person.run(`Person ${String(Math.ceil(i / 2)).padStart(3, '0')}`, `p${i}@example.com`, off ? 'offboarded' : 'active', off ? '2026-02-01' : null);
  }
  db.prepare("INSERT INTO employee_private (employee_id, address, updated_at, updated_by) VALUES (2, 'Old Street 1', '2026-01-01', 'hr')").run();
  const ask = db.prepare(
    "INSERT INTO profile_requests (employee_id, field, proposed, status, requested_by, requested_at) VALUES (?, ?, 'New', ?, 'x', '2026-03-01')",
  );
  for (let i = 1; i <= 90; i += 1) ask.run((i % 3) + 1, i % 2 ? 'name' : 'address', i % 3 === 0 ? 'pending' : 'withdrawn');
  app = createApp({ db, auth });
  hr = `${COOKIE_NAME}=${openSessions(db, auth).create('hr@example', 'edit')}`;
});

const get = (path: string) => request(app).get(path).set('Cookie', hr);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);

describe.each([
  ['/api/employees?status=', 'employees', 130],
  ['/api/profile-requests', 'requests', 90],
])('%s pages', (path, key, total) => {
  it('returns 50 by default with the total of every row', async () => {
    const res = await get(path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
  });

  it('slices by limit and offset, in a stable order across pages', async () => {
    const all: number[] = [];
    for (let offset = 0; offset < total; offset += 50) all.push(...ids((await get(withQuery(path, `offset=${offset}`))).body[key]));
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
    const res = await get(withQuery(path, 'limit=9&offset=41')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(41, 50));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'offset=-3', 'offset=z']) {
      expect((await get(withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('the directory counts every match of the status filter', async () => {
    const res = await get('/api/employees?status=offboarded&limit=4').expect(200);
    expect(res.body.total).toBe(26);
    expect(res.body.employees).toHaveLength(4);
  });

  it('change requests count every pending one, with name and current value joined in', async () => {
    const res = await get('/api/profile-requests?status=pending&limit=5').expect(200);
    expect(res.body.total).toBe(30);
    expect(res.body.requests[0]).toMatchObject({ id: 90, employee_id: 1, employee_name: 'Person 001', field: 'address', current: null });
    const addressOfTwo = (await get('/api/profile-requests?status=withdrawn&limit=200').expect(200)).body.requests.find(
      (r: { employee_id: number; field: string }) => r.employee_id === 2 && r.field === 'address',
    );
    expect(addressOfTwo).toMatchObject({ employee_name: 'Person 001', current: 'Old Street 1' });
  });

  it('the manager picker offers every active person, not one page', async () => {
    const res = await get('/api/employees/options').expect(200);
    expect(res.body.employees).toHaveLength(104);
  });
});
