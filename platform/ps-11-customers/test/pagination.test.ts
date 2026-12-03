/** `GET /api/parties` pages, with search and kind applied before the cut. */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { cleanInput, createParty } from '../server/parties.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
let app: Express;

beforeAll(() => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
  });
  // Every name the same: only the id tiebreaker keeps pages apart.
  for (let i = 0; i < 120; i++) createParty(db, cleanInput({ name: 'Acme GmbH', kind: i % 3 === 0 ? 'supplier' : 'customer' }));
  for (let i = 0; i < 10; i++) createParty(db, cleanInput({ name: `Blaustern ${i}` }));
});

const get = (qs: string) => request(app).get(`/api/parties${qs}`).set(svc);

describe('GET /api/parties paging', () => {
  it('returns 50 by default with the total', async () => {
    const res = await get('').expect(200);
    expect(res.body.parties).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 130, limit: 50, offset: 0 });
  });

  it('counts with search and kind applied', async () => {
    const res = await get('?q=acme&kind=supplier&limit=15&offset=30').expect(200);
    expect(res.body).toMatchObject({ total: 40, limit: 15, offset: 30 });
    expect(res.body.parties).toHaveLength(10);
  });

  it('pages equal names in a stable order with no party twice', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < 130; offset += 50) {
      ids.push(...(await get(`?offset=${offset}`).expect(200)).body.parties.map((p: { id: number }) => p.id));
    }
    expect(new Set(ids).size).toBe(130);
    expect(ids).toEqual((await get('?limit=200').expect(200)).body.parties.map((p: { id: number }) => p.id));
  });

  it('refuses a limit above 200', async () => {
    await get('?limit=201').expect(422);
    await get('?offset=-1').expect(422);
  });
});
