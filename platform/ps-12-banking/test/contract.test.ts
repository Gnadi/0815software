import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { Transport } from '../server/transport.js';
import { loadKeySecret } from '../server/keystore.js';
import { serviceCaller } from '../server/callers.js';
import { connectionDetail, createConnection, fetchBankKeys, generateKeys, sendHia, sendIni, verifyBankKeys } from '../server/connections.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { BankingClient, ServiceError } from '../../clients/src/index.js';
import { MockBank } from './mock-bank.js';

/**
 * The way money leaves the house: module → client → PS-12 → (mock) bank.
 *
 * MOD-04's suite talks to a stand-in for this service and this service's
 * suites never use the client, so a renamed status or field would leave both
 * green. Everything MOD-04 decides on is read here through the client.
 */
const SECRET = '66'.repeat(32);
const bank = new MockBank();
let hold: Promise<void> | null = null;
const transport = new Transport({
  post: async (_url, body) => {
    if (hold) await hold;
    return bank.post(body);
  },
});

let db: Database.Database;
let server: Server;
let client: BankingClient;
let baseUrl: string;

const transfer = (id: string) =>
  `<CdtTrfTxInf><PmtId><EndToEndId>${id}</EndToEndId></PmtId><Amt><InstdAmt Ccy="EUR">10.00</InstdAmt></Amt></CdtTrfTxInf>`;
const pain001 = (msgId: string, ids = ['A', 'B']) =>
  Buffer.from(
    `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"><CstmrCdtTrfInitn><GrpHdr><MsgId>${msgId}</MsgId></GrpHdr>` +
      `<PmtInf>${ids.map(transfer).join('')}</PmtInf></CstmrCdtTrfInitn></Document>`,
  );
const pain002 = (msgId: string, group: string, tx = '') =>
  `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><OrgnlGrpInfAndSts><OrgnlMsgId>${msgId}</OrgnlMsgId>` +
  `<GrpSts>${group}</GrpSts></OrgnlGrpInfAndSts>${tx}</CstmrPmtStsRpt></Document>`;

beforeAll(async () => {
  db = openDb(':memory:');
  const ctx = { db, keySecret: loadKeySecret(SECRET), transport, actor: 'admin' };
  createConnection(
    db,
    { key: 'main', displayName: 'Bank', bankKey: 'generic', url: 'https://bank.example/ebics', hostId: bank.hostId, partnerId: 'P1', userId: 'U1' },
    'admin',
  );
  generateKeys(ctx, 'main');
  await sendIni(ctx, 'main');
  await sendHia(ctx, 'main');
  await fetchBankKeys(ctx, 'main');
  const keys = connectionDetail(db, 'main').bank_keys;
  verifyBankKeys(ctx, 'main', {
    authDigest: keys.find((k) => k.purpose === 'AUTH')!.digestFormatted,
    encDigest: keys.find((k) => k.purpose === 'ENC')!.digestFormatted,
  });
  const app = createApp({
    db,
    auth: {
      username: 'admin',
      password: 'p',
      secret: 's',
      ttlHours: 1,
      secureCookie: false,
      callers: [serviceCaller('mod-04-invoice-billing', 'token', ['orders', 'statements', 'tick'])],
    },
    keySecret: SECRET,
    transport,
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new BankingClient({ baseUrl, serviceToken: 'token' });
});

afterAll(() => {
  server.close();
  db.close();
});

describe('BankingClient ↔ PS-12 contract', () => {
  it('previews, submits and reads back a payment file', async () => {
    const input = { connection: 'main', payload: pain001('M1'), idempotencyKey: 'payment-run:M1', actor: 'ada' };
    expect(await client.previewOrder(input)).toMatchObject({ msg_id: 'M1', tx_count: 2, amount_minor: 2000, problems: [] });
    expect(await client.findOrder('main', 'M1')).toBeNull();

    const order = await client.submitOrder(input);
    expect(order).toMatchObject({ status: 'accepted', msg_id: 'M1', created_by: 'ada' });
    expect(bank.received.at(-1)!.orderData.equals(input.payload)).toBe(true);
    expect((await client.submitOrder(input)).public_id).toBe(order.public_id);
    expect((await client.getOrder(order.public_id)).status).toBe('accepted');
    expect((await client.listOrders({ connection: 'main' })).total).toBe(1);
  });

  it('names the transfer the bank refused in a partly executed file', async () => {
    const order = await client.submitOrder({ connection: 'main', payload: pain001('M2', ['A', 'B', 'C']) });
    bank.enqueue(
      { serviceName: 'REP', msgName: 'pain.002' },
      pain002(
        'M2',
        'PART',
        '<OrgnlPmtInfAndSts><TxInfAndSts><OrgnlEndToEndId>B</OrgnlEndToEndId><TxSts>RJCT</TxSts>' +
          '<StsRsnInf><Rsn><Cd>AC04</Cd></Rsn></StsRsnInf></TxInfAndSts></OrgnlPmtInfAndSts>',
      ),
    );
    expect((await client.tick()).orders_updated).toBe(1);
    expect(await client.getOrder(order.public_id)).toMatchObject({
      status: 'partial',
      transfers: [{ end_to_end_id: 'B', status: 'rejected', reason_code: 'AC04' }],
      other_transfers: 'open',
    });
    const { downloads } = await client.listDownloads({ kind: 'status' });
    expect((await client.getDownload(downloads[0]!.public_id)).reports.map((r) => [r.level, r.end_to_end_id, r.status_code])).toEqual([
      ['group', null, 'PART'],
      ['tx', 'B', 'RJCT'],
    ]);
  });

  it('finds the order of a submission whose answer was lost', async () => {
    let release = () => {};
    hold = new Promise((r) => (release = r));
    const impatient = new BankingClient({ baseUrl, serviceToken: 'token', timeoutMs: 50 });
    await expect(impatient.submitOrder({ connection: 'main', payload: pain001('M3') })).rejects.toThrow();
    // Not "never sent": the service is still talking to the bank.
    expect(await client.findOrder('main', 'M3')).toMatchObject({ status: 'queued' });
    release();
    hold = null;
    await expect.poll(async () => (await client.findOrder('main', 'M3'))?.status).toBe('accepted');
  });

  it('refuses in words the caller can show', async () => {
    const err = await client.submitOrder({ connection: 'nope', payload: pain001('M4') }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).status).toBe(404);
    expect((await client.findEntries({})).entries).toEqual([]);
    expect((await client.listStatements()).statements).toEqual([]);
  });
});
