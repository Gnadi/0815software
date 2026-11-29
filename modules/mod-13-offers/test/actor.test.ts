import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import type { OfferDetail } from '../shared/types.js';

/**
 * Rule 4: every write names the person. Withdraw, accept, reject, revise, send
 * and create used to record the literal "admin", whoever pressed the button.
 */

const auth: AuthConfig = { username: 'erika', password: 'pw', secret: 's'.repeat(32), ttlHours: 1, secureCookie: false };
const seller: SellerConfig = { name: 'Beispiel GmbH', addressLines: ['Ring 1', '1010 Wien'], vatId: 'ATU00000000', email: 'offers@example.at' };

describe('the offer history names the person who acted', () => {
  it('records the signed-in person on every staff event', async () => {
    const db = openDb(':memory:');
    seed(db);
    const app = createApp({ db, auth, seller, clock: () => '2026-07-20' });
    const login = await request(app).post('/api/login').send({ username: 'erika', password: 'pw' });
    const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
    const post = (url: string, body: object = {}) => request(app).post(url).set('Cookie', cookie).send(body);
    const draft = async (): Promise<number> => {
      const res = await post('/api/offers', {
        customer_id: 1,
        title: 'Test',
        valid_until: '2026-12-31',
        lines: [{ description: 'Beratung', quantity: 1, unit_price_cents: 10_000, vat_rate: 20 }],
      });
      expect(res.status).toBe(201);
      return res.body.id as number;
    };
    const actors = async (id: number) =>
      ((await request(app).get(`/api/offers/${id}`).set('Cookie', cookie)).body as OfferDetail).events.map((e) => [e.event, e.actor]);

    const accepted = await draft();
    await post(`/api/offers/${accepted}/send`).expect(200);
    await post(`/api/offers/${accepted}/accept`).expect(200);
    expect(await actors(accepted)).toEqual([
      ['created', 'erika'],
      ['sent', 'erika'],
      ['accepted', 'erika'],
    ]);

    const rejected = await draft();
    await post(`/api/offers/${rejected}/send`).expect(200);
    await post(`/api/offers/${rejected}/reject`).expect(200);
    const withdrawn = await draft();
    await post(`/api/offers/${withdrawn}/send`).expect(200);
    await post(`/api/offers/${withdrawn}/withdraw`).expect(200);
    const revised = await draft();
    await post(`/api/offers/${revised}/send`).expect(200);
    const revision = (await post(`/api/offers/${revised}/revise`).expect(201)).body.id as number;

    for (const id of [rejected, withdrawn, revised, revision]) {
      for (const [type, actor] of await actors(id)) expect(actor, `${id} ${type}`).toBe('erika');
    }
  });
});
