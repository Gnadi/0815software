import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPlatform, PaymentNotSentError } from '../server/platform.js';

/**
 * "Did the file go out?" when PS-12's answer never arrives.
 *
 * `banking.test.ts` covers what the module does with each verdict; here is how
 * the verdict is reached, over real sockets. The dangerous mistake is calling
 * a lost answer "not sent": the operator sends again, and everyone is paid
 * twice.
 */
let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});

const order = { public_id: 'ord_1', msg_id: 'M1', status: 'accepted', message: null, transfers: [], other_transfers: 'open' };
const run = { messageId: 'M1', xml: '<Document/>', actor: 'ada' };

/** A PS-12 that drops the submission's connection, and answers lookups as told. */
async function banking(lookup: 'has it' | 'never got it' | 'drops too' | { refuses: number }) {
  server = createServer((req, res) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'POST') {
      if (typeof lookup === 'object') return json(lookup.refuses, { error: 'the connection is suspended' });
      req.on('data', () => {}).on('end', () => req.socket.destroy());
      return;
    }
    if (lookup === 'drops too') return void req.socket.destroy();
    if (req.url!.startsWith('/api/orders/')) return json(200, order);
    json(200, { orders: lookup === 'has it' ? [order] : [], total: 0, limit: 1, offset: 0 });
  }).listen(0);
  await new Promise((r) => server!.once('listening', r));
  return buildPlatform({ bankingUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } as Parameters<typeof buildPlatform>[0]);
}

describe('submitting over a connection that breaks', () => {
  it('finds the order PS-12 recorded before the answer was lost', async () => {
    const platform = await banking('has it');
    expect(await platform.submitPaymentRun(run)).toMatchObject({ orderId: 'ord_1', status: 'accepted' });
  });

  it('says "not sent" only when PS-12 itself says it never got the file, or refused it', async () => {
    await expect((await banking('never got it')).submitPaymentRun(run)).rejects.toBeInstanceOf(PaymentNotSentError);
    server!.close();
    await expect((await banking({ refuses: 409 })).submitPaymentRun(run)).rejects.toThrow(/suspended/);
  });

  it('is certain when nothing listens there at all', async () => {
    const platform = await banking('has it');
    server!.closeAllConnections();
    await new Promise((r) => server!.close(r));
    await expect(platform.submitPaymentRun(run)).rejects.toBeInstanceOf(PaymentNotSentError);
  });

  it('leaves the outcome open when PS-12 cannot be asked either', async () => {
    const err = await (await banking('drops too')).submitPaymentRun(run).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PaymentNotSentError);
  });
});
