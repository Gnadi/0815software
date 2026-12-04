/**
 * Search pages with the shared convention. Identical documents score
 * identically, which is exactly when a page boundary without a tiebreaker
 * shows one hit twice and drops another.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { indexDoc } from '../server/search.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
let app: Express;

beforeAll(() => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
  });
  for (let i = 0; i < 130; i++) {
    indexDoc(db, { collection: 'invoices', id: `d${i}`, title: 'Acme widget', facets: { status: i % 2 ? 'paid' : 'open' } });
  }
});

const get = (qs: string) => request(app).get(`/api/search?collection=invoices&q=acme${qs}`).set(svc);

describe('GET /api/search paging', () => {
  it('returns 50 by default with total, limit and offset', async () => {
    const res = await get('').expect(200);
    expect(res.body.hits).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 130, limit: 50, offset: 0 });
  });

  it('counts with a facet filter and carries each hit’s facets', async () => {
    const res = await get('&facet.status=paid&limit=20&offset=60').expect(200);
    expect(res.body).toMatchObject({ total: 65, limit: 20, offset: 60 });
    expect(res.body.hits).toHaveLength(5);
    for (const h of res.body.hits) expect(h.facets).toEqual({ status: 'paid' });
  });

  it('pages equal scores in a stable order with no hit twice', async () => {
    const ids: string[] = [];
    for (let offset = 0; offset < 130; offset += 40) {
      ids.push(...(await get(`&limit=40&offset=${offset}`).expect(200)).body.hits.map((h: { id: string }) => h.id));
    }
    expect(new Set(ids).size).toBe(130);
    const again = (await get('&limit=200').expect(200)).body.hits.map((h: { id: string }) => h.id);
    expect(ids).toEqual(again);
  });

  it('refuses a limit above 200', async () => {
    await get('&limit=201').expect(422);
  });
});
