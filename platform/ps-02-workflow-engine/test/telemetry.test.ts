import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';
import { hookDigest, newHookSecret } from '../server/hooks.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};

let db: Database.Database;
let app: Express;

beforeEach(() => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
});

describe('telemetry', () => {
  it('reports readiness once migrations are current', async () => {
    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ready: true });
  });

  it('stamps X-Request-Id and echoes a provided one', async () => {
    const fresh = await request(app).get('/api/health');
    expect(fresh.headers['x-request-id']).toMatch(/^[0-9a-f]{16}$/);
    const echoed = await request(app).get('/api/health').set('X-Request-Id', 'fixed-id');
    expect(echoed.headers['x-request-id']).toBe('fixed-id');
  });

  it('exposes request counters in Prometheus text format', async () => {
    await request(app).get('/api/health').expect(200);
    const res = await request(app).get('/api/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('# TYPE http_requests_total counter');
    expect(res.text).toContain('http_requests_total{service="ps-02",path="/api/health",status="200"}');
  });

  it('counts dead and due webhook deliveries', async () => {
    db.prepare(
      "INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES ('t', 'http://x', 's', 1, '2026-07-01T00:00:00Z')",
    ).run();
    const ins = db.prepare(
      "INSERT INTO webhook_deliveries (webhook_id, event_type, payload, status, next_attempt_at, created_at, updated_at) VALUES (1, 't', '{}', ?, '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z')",
    );
    ins.run('dead');
    ins.run('pending');
    ins.run('failed');
    const res = await request(app).get('/api/metrics');
    expect(res.text).toContain('workflow_dead_deliveries{service="ps-02"} 1');
    expect(res.text).toContain('workflow_due_deliveries{service="ps-02"} 2');
  });

  it('keeps the hook token out of the log line and the metrics label', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      const logged = createApp({ db, auth, logRequests: true });
      const secret = newHookSecret();
      db.prepare(
        "INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at) VALUES ('w', 1, 'W', ?, 1, '2026-07-01T00:00:00Z')",
      ).run(JSON.stringify({ initial: 'a', steps: ['a', 'b'], transitions: { a: ['b'] }, terminal: ['b'] }));
      db.prepare(
        "INSERT INTO triggers (workflow_key, type, config, enabled, created_at, hook_secret_hash) VALUES ('w', 'webhook', '{}', 1, '2026-07-01T00:00:00Z', ?)",
      ).run(hookDigest(secret));
      await request(logged).post(`/api/hooks/${secret}`).send({}).expect(202);
      await request(logged).post('/api/hooks/wrong-guess').send({ type: 'order.paid' }).expect(404);
      const metrics = await request(logged).get('/api/metrics');
      expect(metrics.text).toContain('path="/api/hooks/:token",status="202"');
      expect(metrics.text).not.toContain(secret);
      expect(metrics.text).not.toContain('wrong-guess');
    } finally {
      spy.mockRestore();
    }
    const hookLines = lines.filter((l) => l.includes('/api/hooks/'));
    expect(hookLines).toHaveLength(2);
    for (const line of hookLines) {
      expect(JSON.parse(line).path).toBe('/api/hooks/:token');
      expect(line).not.toContain('whk_');
    }
  });
});
