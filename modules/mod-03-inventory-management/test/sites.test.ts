import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';

const auth = { username: 'admin', password: 'admin', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let app: Express;
let cookie: string;
beforeEach(async () => {
  app = createApp({ db: openDb(':memory:'), auth });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'admin' })).headers['set-cookie']![0]!.split(';')[0]!;
});
const call = (method: 'post' | 'put', path: string, body: object) => request(app)[method](path).set('Cookie', cookie).send(body);

describe('an empty installation can be set up in the app', () => {
  it('from the first warehouse to the first purchase order', async () => {
    const warehouse = await call('post', '/api/warehouses', { code: 'vie', name: 'Wien' });
    expect(warehouse.status).toBe(201);
    expect(warehouse.body.code).toBe('VIE');
    const supplier = await call('post', '/api/suppliers', { name: 'Papier Huber GmbH', email: '' });
    expect(supplier.body.email).toBeNull();
    const product = await call('post', '/api/products', { sku: 'P-1', name: 'Papier', unit: 'pcs', reorder_point: 0 });
    const po = await call('post', '/api/purchase-orders', { supplier_id: supplier.body.id, lines: [{ product_id: product.body.id, quantity: 5 }] });
    expect(po.status).toBe(201);
    const receipt = await call('post', '/api/movements', { type: 'receipt', product_id: product.body.id, warehouse_id: warehouse.body.id, quantity: 3 });
    expect(receipt.status).toBe(201);

    // Other modules name the warehouse by its code: fixed once stock moved.
    expect((await call('put', `/api/warehouses/${warehouse.body.id}`, { code: 'WIEN', name: 'Wien' })).status).toBe(409);
    expect((await call('put', `/api/warehouses/${warehouse.body.id}`, { code: 'VIE', name: 'Wien Süd' })).body.name).toBe('Wien Süd');
  });

  it('refuses a duplicate code, a bad code, a bad email and an unknown row', async () => {
    await call('post', '/api/warehouses', { code: 'A', name: 'A' });
    expect((await call('post', '/api/warehouses', { code: 'a', name: 'B' })).status).toBe(422);
    expect((await call('post', '/api/warehouses', { code: 'A B', name: 'B' })).status).toBe(422);
    expect((await call('post', '/api/suppliers', { name: 'X', email: 'nope' })).status).toBe(422);
    expect((await call('put', '/api/suppliers/99', { name: 'X' })).status).toBe(404);
    expect((await call('put', '/api/warehouses/abc', { code: 'C', name: 'C' })).status).toBe(404);
  });

  it('says on the sign-in screen whether the shipped login still works', async () => {
    expect((await request(app).get('/api/auth-mode')).body).toEqual({ sso: false, defaultCredentials: true });
    const real = createApp({ db: openDb(':memory:'), auth: { ...auth, password: 'a-real-one' } });
    expect((await request(real).get('/api/auth-mode')).body.defaultCredentials).toBe(false);
  });
});
