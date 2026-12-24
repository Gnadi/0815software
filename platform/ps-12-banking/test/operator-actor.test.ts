import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { Transport } from '../server/transport.js';
import type { AuthConfig, SeamFetch } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';
import { MockBank } from './mock-bank.js';

/**
 * An operator who signs in through PS-01 is a person, and the history says
 * which one. Only this service's own session used to count as "a person", so
 * a payment sent with a PS-01 token was filed under `service`.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('mod-04-invoice-billing', 'test-service', ['orders'])],
  identityUrl: 'http://ps01.test', identityOrg: 'acme',
};

const BTF = { service_name: 'SCT', scope: 'AT', msg_name: 'pain.001', msg_version: '03', container: 'XML' };

function pain001(msgId: string): string {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>` +
      `<GrpHdr><MsgId>${msgId}</MsgId><NbOfTxs>1</NbOfTxs><CtrlSum>100.00</CtrlSum></GrpHdr>` +
      `<PmtInf><CdtTrfTxInf><Amt><InstdAmt Ccy="EUR">100.00</InstdAmt></Amt></CdtTrfTxInf></PmtInf>` +
      `</CstmrCdtTrfInitn></Document>`,
    'utf8',
  ).toString('base64');
}

// Each run gets its own token: the seam caches verdicts per token.
const TOKEN = `ps01-token-${process.pid}-${Date.now()}`;
const identityFetch: SeamFetch = async (_url, init) => {
  const { token } = JSON.parse(init?.body ?? '{}') as { token: string };
  return {
    ok: true,
    status: 200,
    json: async () =>
      token === TOKEN
        ? { valid: true, org_slug: 'acme', permissions: ['platform:admin'], claims: { userId: 42 } }
        : { valid: false },
  };
};

describe('an operator signed in through PS-01', () => {
  it('is named on the connection and the order, not filed as `service`', async () => {
    const bank = new MockBank();
    const app = createApp({
      db: openDb(':memory:'),
      auth,
      keySecret: '55'.repeat(32),
      transport: new Transport({ post: async (_url, body) => bank.post(body) }),
      identityFetch,
    });
    const as = (path: string) => request(app).post(path).set('Authorization', `Bearer ${TOKEN}`);

    await as('/api/connections')
      .send({
        key: 'main',
        display_name: 'Test Bank',
        bank_key: 'at-sepa',
        url: 'https://bank.example/ebics',
        host_id: bank.hostId,
        partner_id: 'PARTNER1',
        user_id: 'USER1',
      })
      .expect(201);
    await as('/api/connections/main/keys').expect(201);
    await as('/api/connections/main/ini').expect(200);
    await as('/api/connections/main/hia').expect(200);
    const hpb = await as('/api/connections/main/hpb').expect(200);
    const digest = (purpose: string): string =>
      (hpb.body.bank_keys as { purpose: string; digestFormatted: string }[]).find((k) => k.purpose === purpose)!
        .digestFormatted;
    await as('/api/connections/main/verify-bank-keys')
      .send({ auth_digest: digest('AUTH'), enc_digest: digest('ENC') })
      .expect(200);

    const connection = await request(app)
      .get('/api/connections/main')
      .set('Authorization', `Bearer ${TOKEN}`)
      .expect(200);
    const actors = (connection.body.events as { actor: string | null }[]).map((e) => e.actor);
    expect(actors.length).toBeGreaterThan(0);
    expect(actors.every((a) => a === 'ps-01:user:42')).toBe(true);

    // The body field cannot re-attribute a person's own order.
    const order = await as('/api/orders')
      .send({ connection: 'main', btf: BTF, payload_base64: pain001('P1'), actor: 'someone-else' })
      .expect(201);
    expect(order.body.created_by).toBe('ps-01:user:42');
    expect(order.body.events.every((e: { actor: string }) => e.actor === 'ps-01:user:42')).toBe(true);

    // A module's own token names the module behind it, never a person.
    const byModule = await request(app)
      .post('/api/orders')
      .set('X-Service-Token', 'test-service')
      .send({ connection: 'main', btf: BTF, payload_base64: pain001('P2') })
      .expect(201);
    expect(byModule.body.created_by).toBe('module:mod-04-invoice-billing');
  });
});
