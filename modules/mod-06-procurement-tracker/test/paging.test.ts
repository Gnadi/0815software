import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { listPos, poDetail } from '../server/purchase-orders.js';
import { listRfqs, rfqDetail } from '../server/rfqs.js';
import { createRfq } from '../server/rfqs.js';
import type { AuthConfig } from '../server/auth.js';
import type { PoRow, PoStatus, RfqRow } from '../shared/types.js';

/**
 * GET /api/pos and /api/rfqs are paged (`?limit=&offset=`). Their status is
 * derived ("approved" from the frozen tiers, "quoted" from the quotes), so the
 * filter runs in SQL before LIMIT; these tests pin the page sizes, the total
 * under a filter, the stable order, and that the SQL status is the detail's.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);

async function draftPos(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const res = await request(app)
      .post('/api/pos')
      .set('Cookie', cookie)
      .send({ supplier_id: 1, lines: [{ description: 'Paper', quantity: 1, unit: 'pc', unit_price_cents: 1000 + i }] });
    expect(res.status).toBe(201);
  }
}

describe('GET /api/pos paging', () => {
  it('returns 50 by default with the total, and pages in a stable order', async () => {
    const seeded = listPos(db).length;
    await draftPos(60);
    const all = seeded + 60;
    const first = await get('/api/pos');
    expect(first.body.pos).toHaveLength(50);
    expect(first.body).toMatchObject({ total: all, limit: 50, offset: 0 });
    const ids: number[] = [];
    for (let offset = 0; offset < all; offset += 9) {
      ids.push(...((await get(`/api/pos?limit=9&offset=${offset}`)).body.pos as PoRow[]).map((p) => p.id));
    }
    expect(ids).toEqual(listPos(db).map((p) => p.id));
  });

  it('filters on the derived status before the page, and agrees with the detail', async () => {
    await draftPos(5);
    for (const status of ['draft', 'submitted', 'approved', 'ordered', 'closed'] as PoStatus[]) {
      const expected = listPos(db).filter((p) => poDetail(db, p.id).status === status);
      const page = await get(`/api/pos?status=${status}&limit=2`);
      expect(page.body.total, status).toBe(expected.length);
      expect(page.body.pos.map((p: PoRow) => p.id), status).toEqual(expected.slice(0, 2).map((p) => p.id));
    }
    expect(listPos(db).some((p) => p.status === 'approved')).toBe(true);
  });

  it('refuses limits above 200 and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=x', 'offset=-3', 'offset=1.5']) {
      expect((await get(`/api/pos?${q}`)).status, q).toBe(422);
    }
  });

  it('counts the export over every ordered PO, not one page', async () => {
    const ordered = listPos(db, { status: 'ordered' });
    const res = await get('/api/export/summary');
    expect(res.body).toEqual({ count: ordered.length, total_cents: ordered.reduce((s, p) => s + p.total_cents, 0) });
  });
});

describe('GET /api/rfqs paging', () => {
  it('pages, totals under a filter and derives "quoted" like the detail', async () => {
    for (let i = 0; i < 55; i++) {
      createRfq(db, { title: `Toner ${i}`, dueDate: null, note: null, lines: [{ description: 'Toner', quantity: 2, unit: 'pc' }] });
    }
    const all = listRfqs(db).length;
    const first = await get('/api/rfqs');
    expect(first.body.rfqs).toHaveLength(50);
    expect(first.body).toMatchObject({ total: all, limit: 50, offset: 0 });
    const search = await get('/api/rfqs?search=Toner&limit=10&offset=50');
    expect(search.body.total).toBe(55);
    expect(search.body.rfqs).toHaveLength(5);

    for (const row of listRfqs(db)) {
      const { awarded_at: _a, closed_at: _c, lines: _l, invitations: _i, quotes: _q, ...detail } = rfqDetail(db, row.id);
      expect(row).toEqual(detail);
    }
    const quoted = listRfqs(db).filter((r) => r.status === 'quoted');
    expect(quoted.length).toBeGreaterThan(0);
    const page = await get('/api/rfqs?status=quoted');
    expect(page.body.total).toBe(quoted.length);
    expect(page.body.rfqs.map((r: RfqRow) => r.id)).toEqual(quoted.map((r) => r.id));
    expect((await get('/api/rfqs?limit=1000')).status).toBe(422);
  });
});
