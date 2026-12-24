import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { createDraft, decideOffer, finalizeOffer, listOffers, offerDetail, reviseOffer } from '../server/offers.js';
import type { AuthConfig } from '../server/auth.js';
import type { OfferRow, OfferStatus } from '../shared/types.js';

/**
 * GET /api/offers is paged (`?limit=&offset=`). "expired" is derived from the
 * clock, so the status filter derives it in SQL before LIMIT. Pinned here:
 * page sizes, the total under each status, the stable order, and that every
 * listed row is the row its detail derives (totals, supersession included).
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const seller = { name: 'Beispiel GmbH', addressLines: ['Ring 1', '1010 Wien'], vatId: 'ATU00000000', email: 'offers@example.at' };
const TODAY = '2026-07-20';

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth, seller, clock: () => TODAY });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
  for (let i = 0; i < 60; i++) {
    const id = createDraft(
      db,
      {
        customerId: 1,
        title: `Bulk ${i}`,
        // Every fourth one runs out before today.
        validUntil: i % 4 === 0 ? '2026-07-01' : '2026-12-31',
        intro: null,
        terms: null,
        lines: [
          { description: 'Work', quantity: 1 + i, unitPriceCents: 1999, vatRate: 20, discountPercent: i % 3 === 0 ? 10 : 0 },
          { description: 'Book', quantity: 1, unitPriceCents: 1500, vatRate: 10, discountPercent: 0 },
        ],
      },
      'admin',
    );
    if (i % 2 === 0) finalizeOffer(db, id, { sentDate: '2026-06-15', actor: 'admin' });
    if (i % 10 === 2) decideOffer(db, id, 'accepted', { actor: 'admin', today: '2026-06-20' });
    if (i === 6) reviseOffer(db, id, { actor: 'admin' });
  }
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);

describe('GET /api/offers paging', () => {
  it('returns 50 by default with the total, and pages in a stable order', async () => {
    const all = listOffers(db, {}, TODAY);
    const first = await get('/api/offers');
    expect(first.body.offers).toHaveLength(50);
    expect(first.body).toMatchObject({ total: all.length, limit: 50, offset: 0 });
    const ids: number[] = [];
    for (let offset = 0; offset < all.length; offset += 17) {
      ids.push(...((await get(`/api/offers?limit=17&offset=${offset}`)).body.offers as OfferRow[]).map((o) => o.id));
    }
    expect(ids).toEqual(all.map((o) => o.id));
  });

  it('filters the derived status before the page, and every row is its detail’s', async () => {
    const all = listOffers(db, {}, TODAY);
    for (const row of all) {
      const { intro: _i, terms: _t, discount_cents: _d, lines: _l, vat_breakdown: _v, events: _e, followups: _f, recipient: _r, revision_draft_id: _rd, supersedes_number: _s, superseded_by_number: _b, public_token: _p, public_path: _pp, ...detail } =
        offerDetail(db, row.id, { today: TODAY });
      expect(row).toEqual(detail);
    }
    for (const status of ['draft', 'sent', 'expired', 'accepted', 'rejected', 'withdrawn', 'superseded'] as OfferStatus[]) {
      const expected = all.filter((o) => o.status === status);
      const page = await get(`/api/offers?status=${status}&limit=4`);
      expect(page.status, status).toBe(200);
      expect(page.body.total, status).toBe(expected.length);
      expect((page.body.offers as OfferRow[]).map((o) => o.id), status).toEqual(expected.slice(0, 4).map((o) => o.id));
    }
    expect(all.some((o) => o.status === 'expired')).toBe(true);
    expect(all.some((o) => o.superseded_by_id !== null)).toBe(true);
  });

  it('applies the search before the page', async () => {
    const page = await get('/api/offers?search=Bulk%201&limit=5');
    expect(page.body.total).toBe(listOffers(db, { search: 'Bulk 1' }, TODAY).length);
    expect(page.body.offers).toHaveLength(5);
  });

  it('refuses a limit above 200 and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=2.5', 'offset=-1']) {
      expect((await get(`/api/offers?${q}`)).status, q).toBe(422);
    }
  });
});
