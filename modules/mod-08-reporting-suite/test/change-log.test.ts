import Database from 'better-sqlite3';
import express, { type Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountChangeLog } from '../server/change-log.js';

/** Copy-in, like server/change-log.ts: who changed what, whichever route did it. */

let db: Database.Database;
let app: Express;
let actor: string;

beforeEach(() => {
  db = new Database(':memory:');
  actor = 'ada@example';
  app = express();
  app.use(express.json());
  mountChangeLog(app, { db, actorOf: () => actor, readOnly: ['POST /api/preview'], mayRead: () => actor !== 'nobody@example' });
  app.post('/api/things', (_req, res) => res.status(201).json({ thing: { id: 7 } }));
  app.put('/api/things/:id/parts/:part', (_req, res) => res.json({ ok: true }));
  app.delete('/api/things/:id', (_req, res) => res.status(204).end());
  app.post('/api/refused', (_req, res) => res.status(422).json({ error: 'no' }));
  for (const path of ['/api/preview', '/api/logout', '/api/sessions/revoke', '/api/mcp/keys']) app.post(path, (_req, res) => void res.json({ ok: true }));
});

const log = async () => (await request(app).get('/api/change-log').expect(200)).body as { changes: Record<string, unknown>[]; total: number };

describe('the change log', () => {
  it('names the person, the route, the record and the fields — never what was in them', async () => {
    await request(app).post('/api/things').send({ name: 'Secret Name', price: 5, 'odd key!': 1 }).expect(201);
    actor = 'bob@example';
    await request(app).put('/api/things/7/parts/a-1').send({ note: 'x' }).expect(200);
    await request(app).delete('/api/things/7').expect(204);
    const { changes, total } = await log();
    expect(total).toBe(3);
    expect(changes.map(({ actor: who, route, subject, fields }) => [who, route, subject, fields])).toEqual([
      ['bob@example', 'DELETE /api/things/:id', '7', []],
      ['bob@example', 'PUT /api/things/:id/parts/:part', '7/a-1', ['note']],
      ['ada@example', 'POST /api/things', '7', ['name', 'price']],
    ]);
    expect(JSON.stringify(db.prepare('SELECT * FROM change_log').all())).not.toContain('Secret Name');
  });

  it('holds only what went through, and leaves sessions and AI apps to their own ledgers', async () => {
    await request(app).post('/api/refused').send({}).expect(422);
    await request(app).post('/api/nowhere').send({}).expect(404);
    for (const path of ['/api/preview', '/api/logout', '/api/sessions/revoke', '/api/mcp/keys']) await request(app).post(path).expect(200);
    expect((await log()).total).toBe(0);
  });

  it('is only ever added to', async () => {
    await request(app).delete('/api/things/7').expect(204);
    expect(() => db.prepare("UPDATE change_log SET actor = 'someone else'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM change_log').run()).toThrow(/append-only/);
  });

  it('is paged, can be asked about one person, and is not for everybody', async () => {
    for (let i = 0; i < 3; i += 1) await request(app).delete(`/api/things/${i}`).expect(204);
    const page = await request(app).get('/api/change-log?limit=1&offset=1').expect(200);
    expect(page.body).toMatchObject({ total: 3, limit: 1, offset: 1, changes: [{ subject: '1' }] });
    expect((await request(app).get('/api/change-log?actor=bob@example').expect(200)).body.total).toBe(0);
    await request(app).get('/api/change-log?limit=9999').expect(422);
    actor = 'nobody@example';
    await request(app).get('/api/change-log').expect(403);
  });
});
