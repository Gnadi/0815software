import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { admit, identifyCaller, parseServiceCallers, serviceCaller } from '../server/callers.js';

const TOKEN = 'a'.repeat(64);
const PROD = { NODE_ENV: 'production' };

describe('SERVICE_CALLERS', () => {
  it('parses callers, their principals and scopes (a scope may contain colons)', () => {
    const callers = parseServiceCallers(`mod-04-invoice-billing:${TOKEN}:next,objects:invoices  ticker:${'b'.repeat(64)}:tick`, PROD);
    expect(callers.map((c) => [c.id, c.principal, [...c.scopes]])).toEqual([
      ['mod-04-invoice-billing', 'module:mod-04-invoice-billing', ['next', 'objects:invoices']],
      ['ticker', 'stack:ticker', ['tick']],
    ]);
    expect(identifyCaller(callers, TOKEN)?.id).toBe('mod-04-invoice-billing');
    expect(identifyCaller(callers, 'a'.repeat(63))).toBeNull();
  });

  it('is the dev token with every scope when unset, and closed when unset in production', () => {
    expect(parseServiceCallers(undefined, {}).map((c) => [c.id, [...c.scopes]])).toEqual([['dev', ['*']]]);
    expect(parseServiceCallers(undefined, PROD)).toEqual([]);
  });

  it('refuses in production what development tolerates', () => {
    expect(() => parseServiceCallers('dev:dev-service-token:next', PROD)).toThrow(/shipped dev token/);
    expect(() => parseServiceCallers('mod-04:short:next', PROD)).toThrow(/shorter than 32/);
    expect(() => parseServiceCallers(`mod-04:${TOKEN}:*`, PROD)).toThrow(/every scope/);
  });

  it('refuses a malformed list anywhere', () => {
    expect(() => parseServiceCallers('mod-04', {})).toThrow(/is not/);
    expect(() => parseServiceCallers('mod-04:tok:', {})).toThrow(/no scope/);
    expect(() => parseServiceCallers('a:tok:x b:tok:y', {})).toThrow(/shares its token/);
    expect(() => parseServiceCallers('a:t1:x a:t2:y', {})).toThrow(/listed twice/);
    expect(() => parseServiceCallers('A:t1:x', {})).toThrow(/lowercase/);
  });

  it('admits with 401 for nobody, 403 for the wrong scope', () => {
    const callers = [serviceCaller('mod-04-invoice-billing', 'tok', ['next'])];
    expect(admit(callers, undefined, 'next')).toMatchObject({ ok: false, status: 401 });
    expect(admit(callers, 'nope', 'next')).toMatchObject({ ok: false, status: 401 });
    expect(admit(callers, 'tok', 'sequences')).toMatchObject({ ok: false, status: 403 });
    expect(admit(callers, 'tok', 'next')).toMatchObject({ ok: true });
  });
});

describe('per-caller service tokens on PS-15', () => {
  const app = createApp({
    db: openDb(':memory:'),
    auth: {
      username: 'admin',
      password: 'p',
      secret: 's',
      ttlHours: 1,
      secureCookie: false,
      callers: [serviceCaller('mod-04-invoice-billing', 'billing-token', ['read']), serviceCaller('mod-18-ai-agents', 'agents-token', ['sessions'])],
    },
  });
  it('lets a module granted read have an invoice read, and refuses a token without the scope', async () => {
    const text = { text: 'Rechnungsnummer R-1\nGesamtbetrag 12,00' };
    expect((await request(app).post('/api/read/invoice').set({ 'X-Service-Token': 'billing-token' }).send(text)).status).toBe(200);
    expect((await request(app).get('/api/status').set({ 'X-Service-Token': 'billing-token' })).body).toEqual({ ai: { configured: false } });
    expect((await request(app).post('/api/read/invoice').set({ 'X-Service-Token': 'agents-token' }).send(text)).status).toBe(403);
    expect((await request(app).post('/api/read/invoice').send(text)).status).toBe(401);
    // The record of readings is the admin's, not a module's.
    expect((await request(app).get('/api/readings').set({ 'X-Service-Token': 'billing-token' })).status).toBe(401);
  });
});
