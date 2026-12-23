import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';

const auth = { username: 'agent', password: 'agent', secret: 'test-secret', ttlHours: 1, secureCookie: false, intakeSecret: 'test-intake-secret' };

let app: Express;
let cookie: string;
beforeEach(async () => {
  app = createApp({ db: openDb(':memory:'), auth });
  cookie = (await request(app).post('/api/login').send({ username: 'agent', password: 'agent' })).headers['set-cookie']![0]!.split(';')[0]!;
});

describe('the agent roster', () => {
  it('starts empty in production, and a manager fills it', async () => {
    const mara = await request(app).post('/api/agents').set('Cookie', cookie).send({ name: ' Mara ', email: 'Mara@Firma.at' });
    expect(mara.status).toBe(201);
    expect(mara.body).toMatchObject({ name: 'Mara', email: 'mara@firma.at' });
    expect((await request(app).post('/api/agents').set('Cookie', cookie).send({ name: 'M', email: 'MARA@firma.at' })).status).toBe(422);
    expect((await request(app).post('/api/agents').set('Cookie', cookie).send({ name: '', email: 'x' })).status).toBe(422);
    expect((await request(app).put(`/api/agents/${mara.body.id}`).set('Cookie', cookie).send({ name: 'Mara Ellison', email: 'mara@firma.at' })).body.name).toBe('Mara Ellison');
    expect((await request(app).put('/api/agents/99').set('Cookie', cookie).send({ name: 'X', email: 'x@y.z' })).status).toBe(404);
    expect((await request(app).get('/api/agents').set('Cookie', cookie)).body.agents).toHaveLength(1);
  });
});
