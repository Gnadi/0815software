import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { withTheFile } from './with-the-file.js';
import { Transport } from '../server/transport.js';
import { loadKeySecret } from '../server/keystore.js';
import {
  connectionDetail,
  createConnection,
  fetchBankKeys,
  generateKeys,
  sendHia,
  sendIni,
  suspend,
  verifyBankKeys,
  type ExchangeContext,
} from '../server/connections.js';
import {
  closeInterruptedOrders,
  countOrders,
  foldStatus,
  listOrders,
  applyVop,
  orderDetail,
  resolveBtf,
  previewOrder,
  splitSegments,
  submitOrder,
  SEGMENT_LIMIT,
  type OrderContext,
} from '../server/orders.js';
import { formatMinor, inspectPayload, parseDecimalToMinor } from '../server/payload.js';
import { DomainError } from '../server/errors.js';
import { MockBank } from './mock-bank.js';
import type { BtfInput, FieldError } from '../shared/types.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Uploading a payment file, against a bank that checks what it is sent.
 *
 * The properties this suite exists for, in the order they matter:
 *
 *  1. **A file is submitted at most once** — on the caller's key, and again on
 *     the file's own MsgId for a caller that forgot one.
 *  2. **Nothing is signed before every refusal has had its chance.** At
 *     signature class E the signature *is* the payment, so a ceiling that only
 *     triggered after signing would be no ceiling at all. The assertion for
 *     this is `bank.requests` staying empty.
 *  3. **`rejected` and `failed` stay apart** — a decision versus an unknown.
 */

const KEY_SECRET = loadKeySecret('22'.repeat(32));

const BTF: BtfInput = {
  service_name: 'SCT',
  scope: 'AT',
  msg_name: 'pain.001',
  msg_version: '03',
  container: 'XML',
};

let db: Database.Database;
let bank: MockBank;
let ctx: OrderContext & ExchangeContext;

function fixedClock(): () => string {
  let tick = 0;
  return () => `2026-08-20T10:${String(tick++ % 60).padStart(2, '0')}:00Z`;
}

/**
 * A pain.001 with real numbers in it — enough for `payload.ts` to read, which
 * is what the ceilings are checked against.
 */
function pain001(opts: { msgId: string; total: string; count: number; ccy?: string }): Buffer {
  const ccy = opts.ccy ?? 'EUR';
  // The transactions must add up to the stated CtrlSum exactly — payload.ts
  // checks — so the first one carries the remainder of an uneven split.
  const totalMinor = parseDecimalToMinor(opts.total)!;
  const share = Math.floor(totalMinor / opts.count);
  const amountOf = (i: number): string => formatMinor(i === 0 ? totalMinor - share * (opts.count - 1) : share);
  const tx = Array.from(
    { length: opts.count },
    (_unused, i) => `<CdtTrfTxInf><PmtId><EndToEndId>E2E-${i}</EndToEndId></PmtId>` +
      `<Amt><InstdAmt Ccy="${ccy}">${amountOf(i)}</InstdAmt></Amt>` +
      `<Cdtr><Nm>Creditor ${i}</Nm></Cdtr>` +
      `<CdtrAcct><Id><IBAN>AT611904300234573201</IBAN></Id></CdtrAcct></CdtTrfTxInf>`,
  ).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>` +
      `<GrpHdr><MsgId>${opts.msgId}</MsgId><CreDtTm>2026-08-20T10:00:00</CreDtTm>` +
      `<NbOfTxs>${opts.count}</NbOfTxs><CtrlSum>${opts.total}</CtrlSum>` +
      `<InitgPty><Nm>Test Debtor</Nm></InitgPty></GrpHdr>` +
      `<PmtInf><PmtInfId>P1</PmtInfId><PmtMtd>TRF</PmtMtd>${tx}</PmtInf>` +
      `</CstmrCdtTrfInitn></Document>`,
    'utf8',
  );
}

/** The field problems behind a 422, which is where the readable message is. */
async function refusal(promise: Promise<unknown>): Promise<FieldError[]> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(422);
    return (err as DomainError).details;
  }
  throw new Error('expected the submission to be refused');
}

async function bringUp(overrides: Record<string, unknown> = {}): Promise<void> {
  createConnection(
    db,
    {
      key: 'main',
      displayName: 'Test Bank',
      bankKey: 'generic',
      url: 'https://bank.example/ebics',
      hostId: bank.hostId,
      partnerId: 'PARTNER1',
      userId: 'USER1',
      ...overrides,
    },
    'admin',
  );
  const key = (overrides.key as string | undefined) ?? 'main';
  generateKeys(ctx, key);
  await sendIni(ctx, key);
  await sendHia(ctx, key);
  await fetchBankKeys(ctx, key);
  const detail = connectionDetail(db, key);
  verifyBankKeys(ctx, key, {
    authDigest: detail.bank_keys.find((k) => k.purpose === 'AUTH')!.digestFormatted,
    encDigest: detail.bank_keys.find((k) => k.purpose === 'ENC')!.digestFormatted,
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  bank = new MockBank();
  ctx = {
    db,
    keySecret: KEY_SECRET,
    transport: new Transport({ post: async (_url, body) => bank.post(body) }),
    actor: 'mod-04',
    now: fixedClock(),
  };
});

/**
 * Two answers that cannot both be true.
 *
 * `settled` says the money moved and `rejected` says it did not. Both orders
 * of arrival are reachable and both are ordinary bank behaviour — a SEPA
 * return lands days after a settlement, and a bank that refused an order in
 * its customer protocol can still send a status report for the same MsgId.
 *
 * Folding to whichever came last picks a side on recency alone, and that
 * choice is not cosmetic: MOD-04 releases a run's items back into the pool on
 * `rejected` and marks the run executed on `settled`. So the fold decides
 * between paying a supplier twice and leaving a real invoice unpaid.
 */
describe('an order the bank has answered twice, in opposite directions', () => {
  const stream = (...types: string[]) =>
    types.map((type) => ({ type, ebics_code: null, meta: {}, actor: null, created_at: '' }));

  it('does not call a returned payment refused, nor a refused one paid', () => {
    // A settlement, then a return days later.
    expect(foldStatus(stream('queued', 'accepted', 'settled', 'rejected'))).toBe('contested');
    // A refusal in the customer protocol, then a status report saying settled.
    expect(foldStatus(stream('queued', 'accepted', 'rejected', 'settled'))).toBe('contested');
  });

  it('is terminal — a third answer is more to read, not a resolution', () => {
    expect(foldStatus(stream('accepted', 'settled', 'rejected', 'settled'))).toBe('contested');
    // A partial refusal is an ending too: whole answers contradict it.
    expect(foldStatus(stream('accepted', 'partial', 'partial'))).toBe('partial');
    expect(foldStatus(stream('accepted', 'partial', 'rejected'))).toBe('contested');
    expect(foldStatus(stream('accepted', 'settled', 'partial'))).toBe('contested');
    expect(foldStatus(stream('accepted', 'settled', 'rejected', 'failed'))).toBe('contested');
  });

  it('leaves the ordinary paths alone', () => {
    // `accepted` means the bank took the FILE, not that the payment worked, so
    // a later refusal is the normal path and not a contradiction.
    expect(foldStatus(stream('queued', 'initialised', 'transferred', 'accepted', 'rejected'))).toBe('rejected');
    expect(foldStatus(stream('queued', 'accepted', 'settled'))).toBe('settled');
    // `failed` means UNKNOWN — the conversation broke — so a later definite
    // answer resolves it rather than contradicting it.
    expect(foldStatus(stream('queued', 'initialised', 'failed', 'settled'))).toBe('settled');
    expect(foldStatus(stream('queued', 'initialised', 'failed', 'rejected'))).toBe('rejected');
  });
});

// ── The happy path ────────────────────────────────────────────────────

describe('submitting a payment file', () => {
  it('gets the file to the bank, signed, and comes back accepted', async () => {
    await bringUp();
    const payload = pain001({ msgId: 'MOD04-20260820-abcdef01', total: '1234.56', count: 2 });

    const { order, replayed } = await submitOrder(ctx, { connection: 'main', btf: BTF, payload });

    expect(replayed).toBe(false);
    expect(order.status).toBe('accepted');
    expect(order.msg_id).toBe('MOD04-20260820-abcdef01');
    expect(order.amount_minor).toBe(123_456);
    expect(order.tx_count).toBe(2);
    expect(order.transaction_id).toBe('MOCKTX-1');

    // The bank's own view: the plaintext it reassembled is byte-identical to
    // what the caller handed over, and the ES signature held over those bytes.
    expect(bank.received).toHaveLength(1);
    expect(bank.received[0]!.orderData.equals(payload)).toBe(true);
    expect(bank.received[0]!.signatureValid).toBe(true);
  });

  it('sends the BTF the caller asked for, which is what routes the file', async () => {
    await bringUp();
    await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(bank.received[0]!.btf).toEqual({
      serviceName: 'SCT',
      scope: 'AT',
      option: null,
      msgName: 'pain.001',
      msgVersion: '03',
    });
  });

  it('walks the event stream in order, and folds it to `accepted`', async () => {
    await bringUp();
    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.events.map((e) => e.type)).toEqual([
      'queued',
      'initialised',
      'segment_sent',
      'transferred',
      'accepted',
    ]);
    expect(order.ebics_code).toBe('000000');
  });

  it('lists orders newest first, and 404s on an unknown id', async () => {
    await bringUp();
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M1', total: '1.00', count: 1 }) });
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M2', total: '2.00', count: 1 }) });

    expect(listOrders(db).map((o) => o.msg_id)).toEqual(['M2', 'M1']);
    expect(listOrders(db, { connection: 'main' })).toHaveLength(2);
    expect(() => orderDetail(db, 'ord_nope')).toThrow(DomainError);
  });
});

// ── Submitted at most once ────────────────────────────────────────────

/**
 * `failed` and `rejected` are not two words for one thing: MOD-04 pays the
 * invoices of a `rejected` file again. An answer nobody can attribute to the
 * bank, or a fault that says nothing about the file, must stay `failed`.
 */
describe('an answer that settles nothing leaves the order `failed`, never `rejected`', () => {
  const PAYLOAD = () => pain001({ msgId: 'M-doubt', total: '10.00', count: 1 });
  /** Tamper with the bank's nth answer to an order (1 = initialisation, 2 = transfer). */
  const tampering = (nth: number, change: (answer: string) => string) => {
    let seen = 0;
    ctx.transport = new Transport({
      post: async (_url, body) => {
        const res = await bank.post(body);
        seen += 1;
        return seen === nth ? { ...res, body: change(res.body) } : res;
      },
    });
  };
  const submit = async () => (await submitOrder(ctx, { connection: 'main', btf: BTF, payload: PAYLOAD() })).order;

  it.each([
    ['unsigned', 1, (xml: string) => xml.replace(/<e:AuthSignature>.*<\/e:AuthSignature>/s, ''), /AuthSignature/],
    ['signed over something else', 1, (xml: string) => xml.replace('MOCKTX-1', 'MOCKTX-9'), /digest/],
    ['unsigned', 2, (xml: string) => xml.replace(/<e:AuthSignature>.*<\/e:AuthSignature>/s, ''), /AuthSignature/],
    ['signed over something else', 2, (xml: string) => xml.replace('OK</e:ReportText>', 'Okay</e:ReportText>'), /digest/],
  ])('%s, answer %i', async (_what, nth, change, why) => {
    await bringUp();
    tampering(nth, change);
    const order = await submit();
    expect(order.status).toBe('failed');
    expect(order.events.at(-1)).toMatchObject({ type: 'failed', meta: { message: expect.stringMatching(why) } });
    expect(order.events.map((e) => e.type)).not.toContain('transferred');
  });

  it('a technical fault the bank may not have next time', async () => {
    await bringUp();
    bank.configure({ technicalFaultWith: '061099' });
    const order = await submit();
    expect(order.status).toBe('failed');
    expect(order.events.at(-1)).toMatchObject({ type: 'failed', ebics_code: '061099' });
  });
});

describe('a payment file is submitted at most once', () => {
  it('returns the first order for a repeated idempotency key', async () => {
    await bringUp();
    const input = {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '500.00', count: 1 }),
      idempotencyKey: 'payment-run:M1',
    };

    const first = await submitOrder(ctx, input);
    const second = await submitOrder(ctx, input);

    expect(second.replayed).toBe(true);
    expect(second.order.public_id).toBe(first.order.public_id);
    expect(bank.received).toHaveLength(1);
  });

  it('catches the same file under a DIFFERENT key, on its MsgId', async () => {
    await bringUp();
    const payload = pain001({ msgId: 'M1', total: '500.00', count: 1 });

    const first = await submitOrder(ctx, { connection: 'main', btf: BTF, payload, idempotencyKey: 'a' });
    // A caller that retried through a different code path, or invented a
    // second key for the same run. The bank must still see one file.
    const second = await submitOrder(ctx, { connection: 'main', btf: BTF, payload, idempotencyKey: 'b' });

    expect(second.replayed).toBe(true);
    expect(second.order.public_id).toBe(first.order.public_id);
    expect(bank.received).toHaveLength(1);
  });

  it('catches it with no key at all', async () => {
    await bringUp();
    const payload = pain001({ msgId: 'M1', total: '500.00', count: 1 });
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload });
    const again = await submitOrder(ctx, { connection: 'main', btf: BTF, payload });

    expect(again.replayed).toBe(true);
    expect(bank.received).toHaveLength(1);
  });

  it('catches an EDITED file that kept the same MsgId', async () => {
    await bringUp();
    await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '500.00', count: 1 }),
    });
    // Same MsgId, different money: the dangerous case, because a caller could
    // believe it had corrected a file when the bank will refuse the id.
    const edited = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '9000.00', count: 1 }),
    });

    expect(edited.replayed).toBe(true);
    expect(edited.order.amount_minor).toBe(50_000);
    expect(bank.received).toHaveLength(1);
  });

  it('names the fix when the earlier attempt was refused', async () => {
    await bringUp();
    bank.configure({ rejectUploadsWith: '091303' });
    const payload = pain001({ msgId: 'M1', total: '500.00', count: 1 });
    const first = await submitOrder(ctx, { connection: 'main', btf: BTF, payload });
    expect(first.order.status).toBe('rejected');

    // Resubmitting under the same MsgId would be refused by the bank's own
    // duplicate check, so saying so beats a bare 409.
    await expect(submitOrder(ctx, { connection: 'main', btf: BTF, payload })).rejects.toThrow(/new MsgId/);
  });

  it('lets the same MsgId through on a DIFFERENT connection', async () => {
    await bringUp();
    await bringUp({ key: 'second', partnerId: 'PARTNER2', userId: 'USER2' });
    const payload = pain001({ msgId: 'M1', total: '10.00', count: 1 });

    await submitOrder(ctx, { connection: 'main', btf: BTF, payload });
    const other = await submitOrder(ctx, { connection: 'second', btf: BTF, payload });

    // Uniqueness is per connection: two banks are two duplicate checks.
    expect(other.replayed).toBe(false);
    expect(bank.received).toHaveLength(2);
  });

  it('scopes the caller’s key to its connection', async () => {
    await bringUp();
    await bringUp({ key: 'second', partnerId: 'PARTNER2', userId: 'USER2' });

    const first = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
      idempotencyKey: 'payment-run:M1',
    });
    // The same run carried to a SECOND bank, under the same key — which is
    // what MOD-04 would do, since it builds the key from the run's MsgId.
    // Unscoped, this answered with the first bank's order and silently threw
    // the file away.
    const second = await submitOrder(ctx, {
      connection: 'second',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
      idempotencyKey: 'payment-run:M1',
    });

    expect(second.replayed).toBe(false);
    expect(second.order.public_id).not.toBe(first.order.public_id);
    expect(second.order.connection).toBe('second');
    expect(bank.received).toHaveLength(2);
  });

  it('replays only a FINISHED order, and names the state otherwise', async () => {
    await bringUp();
    const payload = pain001({ msgId: 'M1', total: '10.00', count: 1 });
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload });

    // An order stuck at `queued` — the process died between recording it and
    // the bank answering. The guard used to read "replay unless rejected or
    // failed", which returned this as a cheerful success for ever, so the file
    // could never be sent while MOD-04 reported the run as submitted.
    withTheFile(db).prepare("DELETE FROM order_events WHERE type != 'queued'").run();
    expect(orderDetail(db, listOrders(db)[0]!.public_id).status).toBe('queued');

    await expect(submitOrder(ctx, { connection: 'main', btf: BTF, payload })).rejects.toThrow(/is queued/);
  });

  it('says that an upload cut off by a crash has an unknown outcome — to a retry, and at start-up', async () => {
    await bringUp();
    const cutOff = async (msgId: string) => {
      const input = { connection: 'main', btf: BTF, payload: pain001({ msgId, total: '10.00', count: 1 }), idempotencyKey: `payment-run:${msgId}` };
      const { order } = await submitOrder(ctx, input);
      withTheFile(db).prepare("DELETE FROM order_events WHERE type NOT IN ('queued', 'initialised')").run();
      return { input, id: order.public_id };
    };
    // The key used to replay the order in any state, so MOD-04 heard a
    // cheerful answer about a file the bank never got.
    const first = await cutOff('M1');
    const again = await submitOrder(ctx, first.input);
    expect(again).toMatchObject({ replayed: true, order: { status: 'failed' } });
    expect(again.order.message).toMatch(/unknown/);

    const second = await cutOff('M2');
    expect(closeInterruptedOrders(db)).toBe(2); // M1's `failed` went with the DELETE above
    expect(orderDetail(db, second.id).status).toBe('failed');
    expect(closeInterruptedOrders(db)).toBe(0);
  });

  it('a second request while the first is still at the bank hears that, not a failure', async () => {
    await bringUp();
    const input = { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }), idempotencyKey: 'k' };
    const first = submitOrder(ctx, input);
    const meanwhile = await submitOrder(ctx, input);
    expect(meanwhile).toMatchObject({ replayed: true, order: { status: 'queued' } });
    expect((await first).order.status).toBe('accepted');
  });

  it('finds an order by the MsgId of its file', async () => {
    await bringUp();
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }) });
    await submitOrder(ctx, { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M2', total: '10.00', count: 1 }) });
    expect(listOrders(db, { connection: 'main', msgId: 'M1' }).map((o) => o.msg_id)).toEqual(['M1']);
    expect(countOrders(db, { msgId: 'NOPE' })).toBe(0);
  });

  it('records a failure instead of a 500 when the key store cannot be opened', async () => {
    await bringUp();
    // A rotated EBICS_KEY_SECRET is the realistic way this happens. The order
    // exists by then, so it has to carry an outcome rather than leaving a
    // bare `queued` row and an exception.
    ctx.keySecret = Buffer.alloc(32, 0xab);

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });
    expect(order.status).toBe('failed');
    expect(order.message).toMatch(/could not prepare/);
    expect(bank.received).toEqual([]);
  });

  it('gives an opaque file the hash of its bytes as its identity', () => {
    // An unreadable payload cannot pass the ceilings, so it never reaches a
    // submission — but the identity it WOULD be filed under still has to be
    // stable, because that is the layer that catches a resend.
    const opaque = Buffer.from('not xml at all', 'utf8');
    const facts = inspectPayload(opaque, { ...BTF, msg_name: 'camt.999' });

    expect(facts.inspected).toBe(false);
    expect(facts.msgId).toBe(`sha256:${facts.sha256}`);
    expect(inspectPayload(opaque, { ...BTF, msg_name: 'camt.999' }).msgId).toBe(facts.msgId);
  });
});

// ── Refusals that happen before anything is signed ────────────────────

describe('nothing is signed until every refusal has had its chance', () => {
  it('refuses an order on a connection nobody has verified', async () => {
    createConnection(
      db,
      {
        key: 'raw',
        displayName: 'Unverified',
        bankKey: 'generic',
        url: 'https://bank.example/ebics',
        hostId: bank.hostId,
        partnerId: 'P1',
        userId: 'U1',
      },
      'admin',
    );
    generateKeys(ctx, 'raw');
    await sendIni(ctx, 'raw');
    await sendHia(ctx, 'raw');
    await fetchBankKeys(ctx, 'raw');

    const before = bank.requests.length;
    await expect(
      submitOrder(ctx, { connection: 'raw', btf: BTF, payload: pain001({ msgId: 'M1', total: '1.00', count: 1 }) }),
    ).rejects.toThrow(/nobody has confirmed them/);
    expect(bank.requests).toHaveLength(before);
    expect(listOrders(db)).toEqual([]);
  });

  it('refuses an order on a suspended connection', async () => {
    await bringUp();
    suspend(ctx, 'main', 'card lost');
    await expect(
      submitOrder(ctx, { connection: 'main', btf: BTF, payload: pain001({ msgId: 'M1', total: '1.00', count: 1 }) }),
    ).rejects.toThrow(/suspended/);
    expect(bank.received).toEqual([]);
  });

  it('refuses a file over the amount ceiling, without talking to the bank', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 100_000, maxTransfers: 50 });
    const before = bank.requests.length;

    await expect(
      submitOrder(ctx, {
        connection: 'capped',
        btf: BTF,
        payload: pain001({ msgId: 'M1', total: '1000.01', count: 1 }),
      }),
    ).rejects.toMatchObject({ status: 422 });

    expect(bank.requests).toHaveLength(before);
    expect(listOrders(db)).toEqual([]);
  });

  it('refuses a file over the transfer-count ceiling', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 10_000_000, maxTransfers: 3 });
    const problems = await refusal(
      submitOrder(ctx, {
        connection: 'capped',
        btf: BTF,
        payload: pain001({ msgId: 'M1', total: '40.00', count: 4 }),
      }),
    );
    expect(problems[0]!.message).toMatch(/4 transfers/);
    expect(bank.received).toEqual([]);
  });

  it('accepts a file exactly ON the ceiling — the limit is inclusive', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 100_000, maxTransfers: 2 });
    const { order } = await submitOrder(ctx, {
      connection: 'capped',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '1000.00', count: 2 }),
    });
    expect(order.status).toBe('accepted');
  });

  it('refuses a file that mixes currencies — a control sum of unlike things', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 10_000_000, maxTransfers: 50 });
    const mixed = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>' +
        '<GrpHdr><MsgId>MIX-1</MsgId><NbOfTxs>2</NbOfTxs><CtrlSum>200.00</CtrlSum></GrpHdr>' +
        '<PmtInf>' +
        '<CdtTrfTxInf><Amt><InstdAmt Ccy="EUR">100.00</InstdAmt></Amt></CdtTrfTxInf>' +
        '<CdtTrfTxInf><Amt><InstdAmt Ccy="CHF">100.00</InstdAmt></Amt></CdtTrfTxInf>' +
        '</PmtInf></CstmrCdtTrfInitn></Document>',
      'utf8',
    );

    // 200.00 is under the ceiling only if euros and francs are the same thing.
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: BTF, payload: mixed }));
    expect(problems.some((p) => /mixes currencies/.test(p.message))).toBe(true);
    expect(bank.received).toEqual([]);
  });

  it('refuses a payload it cannot read, rather than signing it blind', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 100_000, maxTransfers: 5 });
    const problems = await refusal(
      submitOrder(ctx, {
        connection: 'capped',
        btf: BTF,
        payload: Buffer.from('<Document>not what the BTF says</Document>', 'utf8'),
      }),
    );
    expect(problems[0]!.message).toMatch(/could not be read/);
    expect(bank.received).toEqual([]);
  });
});

// ── The file's claims about itself are not what gets measured ─────────

/** A pain.001 whose header says whatever the test wants, over real transactions. */
function stated(opts: {
  nbOfTxs: string;
  ctrlSum: string;
  amounts: string[];
  block?: { nbOfTxs?: string; ctrlSum?: string };
}): Buffer {
  const tx = opts.amounts
    .map((amount) => `<CdtTrfTxInf><Amt><InstdAmt Ccy="EUR">${amount}</InstdAmt></Amt></CdtTrfTxInf>`)
    .join('');
  const block =
    (opts.block?.nbOfTxs !== undefined ? `<NbOfTxs>${opts.block.nbOfTxs}</NbOfTxs>` : '') +
    (opts.block?.ctrlSum !== undefined ? `<CtrlSum>${opts.block.ctrlSum}</CtrlSum>` : '');
  return Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>' +
      `<GrpHdr><MsgId>LIE-1</MsgId><NbOfTxs>${opts.nbOfTxs}</NbOfTxs><CtrlSum>${opts.ctrlSum}</CtrlSum></GrpHdr>` +
      `<PmtInf><PmtInfId>P1</PmtInfId>${block}${tx}</PmtInf>` +
      '</CstmrCdtTrfInitn></Document>',
    'utf8',
  );
}

describe('ceilings are held against the transactions, not the header', () => {
  const capped = { key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 100_000, maxTransfers: 5 };

  it('refuses a header CtrlSum that understates what the transactions add up to', async () => {
    await bringUp(capped);
    // CtrlSum 1.00 is far under the 1000.00 ceiling; the transfers are not.
    const payload = stated({ nbOfTxs: '2', ctrlSum: '1.00', amounts: ['900.00', '900.00'] });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: BTF, payload }));

    expect(problems.some((p) => /group header states CtrlSum 1\.00 but its transactions add up to 1800\.00/.test(p.message))).toBe(true);
    expect(problems.some((p) => /over this connection’s limit/.test(p.message))).toBe(true);
    expect(bank.received).toEqual([]);
  });

  it('refuses a header NbOfTxs that understates how many transfers the file holds', async () => {
    await bringUp(capped);
    const payload = stated({ nbOfTxs: '1', ctrlSum: '6.00', amounts: ['1.00', '1.00', '1.00', '1.00', '1.00', '1.00'] });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: BTF, payload }));

    expect(problems.some((p) => /states NbOfTxs 1 but holds 6 transactions/.test(p.message))).toBe(true);
    expect(problems.some((p) => /holds 6 transfers, over this connection’s limit of 5/.test(p.message))).toBe(true);
    expect(bank.received).toEqual([]);
  });

  it('refuses a payment block whose own CtrlSum or NbOfTxs disagrees', async () => {
    await bringUp(capped);
    const payload = stated({
      nbOfTxs: '2',
      ctrlSum: '20.00',
      amounts: ['10.00', '10.00'],
      block: { nbOfTxs: '3', ctrlSum: '15.00' },
    });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: BTF, payload }));

    expect(problems.map((p) => p.message)).toEqual([
      'payment block P1 states NbOfTxs 3 but holds 2 transactions',
      'payment block P1 states CtrlSum 15.00 but its transactions add up to 20.00',
    ]);
  });

  it('refuses a file over the ceiling by its real sum even when the header agrees', async () => {
    await bringUp(capped);
    const payload = stated({ nbOfTxs: '2', ctrlSum: '1000.01', amounts: ['500.00', '500.01'] });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: BTF, payload }));
    expect(problems.map((p) => p.message)).toEqual([
      'the file totals 1000.01 which is over this connection’s limit of 1000.00',
    ]);
  });

  it('refuses a transaction whose amount it cannot read, rather than leaving it out of the sum', () => {
    const facts = inspectPayload(stated({ nbOfTxs: '2', ctrlSum: '10.00', amounts: ['10.00', '0.001'] }), BTF);
    expect(facts.amountMinor).toBeNull();
    expect(facts.txCount).toBe(2);
  });

  it('sends a consistent file whose stated and counted figures agree', async () => {
    await bringUp(capped);
    const payload = stated({
      nbOfTxs: '3',
      ctrlSum: '999.99',
      amounts: ['333.33', '333.33', '333.33'],
      block: { nbOfTxs: '3', ctrlSum: '999.99' },
    });
    expect(inspectPayload(payload, BTF)).toMatchObject({ amountMinor: 99_999, txCount: 3, mismatches: [] });
    const { order } = await submitOrder(ctx, { connection: 'capped', btf: BTF, payload });
    expect(order.status).toBe('accepted');
  });
});

// ── Direct debits are measured as transfers are ───────────────────────

/**
 * The fixture is checked against the published Austrian pain.008 subset
 * (`test/schema/austrian/`, namespace rewritten as `camt.test.ts` explains),
 * so the reader is tested on a file a bank would accept — not on one shaped
 * by the same reading of the standard as the code.
 */
const DIRECT_DEBIT = readFileSync(new URL('./fixtures/pain/direct-debit.xml', import.meta.url));
const SDD: BtfInput = { service_name: 'SDD', scope: 'AT', option: 'COR', msg_name: 'pain.008', msg_version: '02', container: 'XML' };
const HAVE_XMLLINT = ((): boolean => {
  try {
    execFileSync('xmllint', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** The fixture with a few of its numbers swapped out. */
function debit(...swaps: Array<[string, string]>): Buffer {
  let xml = DIRECT_DEBIT.toString('utf8');
  for (const [from, to] of swaps) {
    expect(xml).toContain(from);
    xml = xml.replace(from, to);
  }
  return Buffer.from(xml, 'utf8');
}

describe('a direct debit file is read and held to the ceilings', () => {
  const capped = { key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 100_000, maxTransfers: 5 };

  (HAVE_XMLLINT ? it : it.skip)('uses a fixture the published Austrian pain.008 schema accepts', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pain008-')), 'direct-debit.xml');
    writeFileSync(
      file,
      DIRECT_DEBIT.toString('utf8').replaceAll(
        'urn:iso:std:iso:20022:tech:xsd:pain.008.001.02',
        'ISO:pain.008.001.02:APC:STUZZA:payments:004',
      ),
    );
    const schema = new URL('./schema/austrian/pain.008.001.02.austrian.004.xsd', import.meta.url).pathname;
    execFileSync('xmllint', ['--noout', '--schema', schema, file], { stdio: 'pipe' });
  });

  it('counts every DrctDbtTxInf across payment blocks and adds their InstdAmt', () => {
    expect(inspectPayload(DIRECT_DEBIT, SDD)).toMatchObject({
      msgId: 'SDD-2026-11-30-001',
      amountMinor: 36_050,
      txCount: 3,
      currency: 'EUR',
      mismatches: [],
      inspected: true,
    });
  });

  it('sends a consistent direct debit file', async () => {
    await bringUp(capped);
    const { order } = await submitOrder(ctx, { connection: 'capped', btf: SDD, payload: DIRECT_DEBIT });
    expect(order.status).toBe('accepted');
  });

  it('refuses a group header CtrlSum or NbOfTxs its collections do not add up to', async () => {
    await bringUp(capped);
    const payload = debit(['<NbOfTxs>3</NbOfTxs>', '<NbOfTxs>1</NbOfTxs>'], ['<CtrlSum>360.50</CtrlSum>', '<CtrlSum>1.00</CtrlSum>']);
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: SDD, payload }));
    expect(problems.map((p) => p.message)).toEqual([
      'the group header states NbOfTxs 1 but holds 3 transactions',
      'the group header states CtrlSum 1.00 but its transactions add up to 360.50',
    ]);
    expect(bank.received).toEqual([]);
  });

  it('refuses a payment block whose own CtrlSum or NbOfTxs disagrees', async () => {
    await bringUp(capped);
    const payload = debit(['<NbOfTxs>2</NbOfTxs>', '<NbOfTxs>9</NbOfTxs>'], ['<CtrlSum>240.50</CtrlSum>', '<CtrlSum>240.00</CtrlSum>']);
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: SDD, payload }));
    expect(problems.map((p) => p.message)).toEqual([
      'payment block SDD-CORE-1 states NbOfTxs 9 but holds 2 transactions',
      'payment block SDD-CORE-1 states CtrlSum 240.00 but its transactions add up to 240.50',
    ]);
    expect(bank.received).toEqual([]);
  });

  it('holds the real sum to the same amount ceiling as a transfer file', async () => {
    // 360.50 collected against a 300.00 ceiling, with every stated figure honest.
    await bringUp({ ...capped, maxAmountMinor: 30_000 });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: SDD, payload: DIRECT_DEBIT }));
    expect(problems.map((p) => p.message)).toEqual([
      'the file totals 360.50 which is over this connection’s limit of 300.00',
    ]);
    expect(bank.received).toEqual([]);
  });

  it('holds the counted collections to the same count ceiling', async () => {
    await bringUp({ ...capped, maxTransfers: 2 });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: SDD, payload: DIRECT_DEBIT }));
    expect(problems.map((p) => p.message)).toEqual([
      'the file holds 3 direct debits, over this connection’s limit of 2',
    ]);
  });

  it('refuses a collection whose amount it cannot read, rather than leaving it out of the sum', async () => {
    await bringUp(capped);
    const payload = debit(['<InstdAmt Ccy="EUR">120.50</InstdAmt>', '<InstdAmt Ccy="EUR">120.505</InstdAmt>']);
    expect(inspectPayload(payload, SDD)).toMatchObject({ amountMinor: null, txCount: 3 });
    const problems = await refusal(submitOrder(ctx, { connection: 'capped', btf: SDD, payload }));
    expect(problems.some((p) => /amount in the file could not be read/.test(p.message))).toBe(true);
    expect(bank.received).toEqual([]);
  });

  it('does not read a credit transfer as a direct debit, nor the other way round', () => {
    expect(inspectPayload(DIRECT_DEBIT, BTF).inspected).toBe(false);
    expect(inspectPayload(pain001({ msgId: 'M1', total: '10.00', count: 1 }), SDD).inspected).toBe(false);
  });
});

// ── The dry run ───────────────────────────────────────────────────────

describe('previewing an order', () => {
  it('reports what would be sent and stores nothing', async () => {
    await bringUp();
    const before = bank.requests.length;
    const payload = pain001({ msgId: 'M1', total: '77.77', count: 3 });
    const preview = previewOrder(db, { connection: 'main', btf: BTF, payload });

    expect(preview.msg_id).toBe('M1');
    expect(preview.amount_minor).toBe(7_777);
    expect(preview.tx_count).toBe(3);
    expect(preview.problems).toEqual([]);
    expect(listOrders(db)).toEqual([]);
    expect(bank.requests).toHaveLength(before);
  });

  it('reports the ceiling problems a submission would throw on', async () => {
    await bringUp({ key: 'capped', partnerId: 'P2', userId: 'U2', maxAmountMinor: 1_000, maxTransfers: 1 });
    const preview = previewOrder(db, {
      connection: 'capped',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '500.00', count: 2 }),
    });
    expect(preview.problems).toHaveLength(2);
  });
});

// ── Segmentation ──────────────────────────────────────────────────────

describe('segmentation', () => {
  it('leaves a file that fits in one segment alone', () => {
    expect(splitSegments('abcd', 4)).toEqual(['abcd']);
    expect(splitSegments('', 4)).toEqual(['']);
  });

  it('splits on the boundary, keeping every character exactly once', () => {
    const packed = 'x'.repeat(2_500);
    const parts = splitSegments(packed, 1_000);
    expect(parts.map((p) => p.length)).toEqual([1_000, 1_000, 500]);
    expect(parts.join('')).toBe(packed);
  });

  it('defaults to the protocol limit', () => {
    expect(SEGMENT_LIMIT).toBe(1_000_000);
    expect(splitSegments('y'.repeat(SEGMENT_LIMIT))).toHaveLength(1);
    expect(splitSegments('y'.repeat(SEGMENT_LIMIT + 1))).toHaveLength(2);
  });

  it('carries a multi-segment file to the bank intact', async () => {
    await bringUp();
    // A small limit rather than a megabyte of test data — the bank still
    // reassembles, decrypts and checks the digest over the whole file.
    ctx.segmentLimit = 64;
    const payload = pain001({ msgId: 'M1', total: '2000.00', count: 20 });

    const { order } = await submitOrder(ctx, { connection: 'main', btf: BTF, payload });

    expect(order.status).toBe('accepted');
    const sent = order.events.filter((e) => e.type === 'segment_sent');
    expect(sent.length).toBeGreaterThan(1);
    // 1-based, in order, and the last one is marked as such.
    expect(sent.map((e) => e.meta.segment)).toEqual(sent.map((_unused, i) => i + 1));
    expect(sent.at(-1)!.meta.last).toBe(true);
    expect(bank.received[0]!.orderData.equals(payload)).toBe(true);
  });
});

// ── What the bank says, and what it means ─────────────────────────────

describe('the bank’s answer', () => {
  it('records a business rejection as `rejected`, under the code that decided it', async () => {
    await bringUp();
    bank.configure({ rejectUploadsWith: '091303' });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.status).toBe('rejected');
    // Not '000000': a business rejection travels with an OK technical code,
    // and filing it under that would read as success in the order list.
    expect(order.ebics_code).toBe('091303');
    expect(order.message).toMatch(/refused/i);
  });

  it('rejects at initialisation without sending a single segment', async () => {
    await bringUp();
    bank.configure({ rejectInitWith: '091303' });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.status).toBe('rejected');
    expect(order.events.map((e) => e.type)).toEqual(['queued', 'rejected']);
    expect(order.transaction_id).toBeNull();
  });

  it('treats a technical fault that might not recur as `failed`, not `rejected`', async () => {
    await bringUp();
    // 061099 is in the technical range: retryable, and whether the bank has
    // the file is unknown — which is exactly the difference from a rejection.
    bank.configure({ rejectInitWith: undefined });
    ctx.transport = new Transport({
      post: async () => ({
        status: 200,
        body: bank.post(
          '<?xml version="1.0" encoding="UTF-8"?><nope xmlns="urn:org:ebics:H005"/>',
        ).body,
      }),
    });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });
    expect(order.status).toBe('failed');
  });

  it('records `failed` when the conversation breaks, because the outcome is unknown', async () => {
    await bringUp();
    ctx.transport = new Transport({
      post: async () => {
        throw new Error('socket hang up');
      },
    });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.status).toBe('failed');
    expect(order.message).toMatch(/socket hang up/);
    // The order still exists: a caller has to be able to find out that this
    // file may or may not be at the bank.
    expect(orderDetail(db, order.public_id).status).toBe('failed');
  });

  it('refuses to act on a response it cannot attribute to the bank', async () => {
    await bringUp();
    const honest = ctx.transport;
    ctx.transport = new Transport({
      post: async (url, body) => {
        const answer = await honest.send(url, body);
        // One byte of the signed document changed: the AuthSignature must no
        // longer verify, and an unverifiable answer is not an answer.
        return { status: 200, body: answer.replace('<e:ReportText>OK<', '<e:ReportText>Ok<') };
      },
    });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.status).toBe('failed');
    expect(order.message).toMatch(/could not be verified/);
  });

  it('fails an initialisation that returns no transaction id', async () => {
    await bringUp();
    bank.configure({ omitTransactionId: true });

    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    expect(order.status).toBe('failed');
    expect(order.message).toMatch(/no transaction id/);
  });
});

// ── Folding ───────────────────────────────────────────────────────────

describe('folding an order’s events into a status', () => {
  const ev = (type: string) => ({ type, ebics_code: null, meta: {}, actor: null, created_at: '2026-08-20T10:00:00Z' });

  it('starts at `queued` and follows the stream', () => {
    expect(foldStatus([])).toBe('queued');
    expect(foldStatus([ev('queued'), ev('initialised')])).toBe('initialised');
    expect(foldStatus([ev('queued'), ev('initialised'), ev('segment_sent'), ev('transferred')])).toBe('transferred');
  });

  it('will not walk an order back out of a decision', () => {
    // A late progress event — a retry that raced, a replayed webhook — must
    // not turn a rejection back into work in progress.
    expect(foldStatus([ev('rejected'), ev('initialised')])).toBe('rejected');
    expect(foldStatus([ev('accepted'), ev('segment_sent')])).toBe('accepted');
    expect(foldStatus([ev('failed'), ev('transferred')])).toBe('failed');
  });

  it('ignores events it does not know', () => {
    expect(foldStatus([ev('queued'), ev('something_new')])).toBe('queued');
  });
});

// ── The key never leaves ──────────────────────────────────────────────

describe('a private key never leaves the service', () => {
  it('keeps key material out of the order record and its events', async () => {
    await bringUp();
    const { order } = await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });

    const serialised = JSON.stringify(orderDetail(db, order.public_id));
    expect(serialised).not.toMatch(/PRIVATE KEY/);
    expect(serialised).not.toMatch(/BEGIN/);
  });

  it('keeps it off the wire, too', async () => {
    await bringUp();
    await submitOrder(ctx, {
      connection: 'main',
      btf: BTF,
      payload: pain001({ msgId: 'M1', total: '10.00', count: 1 }),
    });
    for (const body of bank.requests) expect(body).not.toMatch(/PRIVATE KEY/);
  });
});

// ── Verification of Payee, where the option slot is already taken ─────

describe('composing the Verification-of-Payee option', () => {
  const SCT = { service_name: 'SCT', scope: 'AT', msg_name: 'pain.001' };

  it('adds nothing when the choice is left to the market', () => {
    // Both published tables read an absent ServiceOption as OPT-OUT for SCT.
    // Saying nothing is a real choice and must stay the default.
    expect(applyVop(SCT, 'default')).toEqual(SCT);
    expect(applyVop(SCT, 'default').option).toBeUndefined();
  });

  it('puts VOO or VOI in an empty option slot', () => {
    expect(applyVop(SCT, 'opt_out').option).toBe('VOO');
    expect(applyVop(SCT, 'opt_in').option).toBe('VOI');
    // And leaves the rest of the BTF exactly as it was.
    expect(applyVop(SCT, 'opt_in').scope).toBe('AT');
  });

  it('refuses to concatenate a code the tables do not publish', () => {
    // The tables DO combine the two — CFD with VOO is "CFDVOO" — but only for
    // some payment kinds: the Austrian table has CFDVOO and THMVOI and no
    // URGVOO at all. Composing by string concatenation would name order types
    // that do not exist, which is how three earlier BTF bugs got in.
    expect(() => applyVop({ ...SCT, option: 'URG' }, 'opt_out')).toThrow(/already puts "URG"/);
    expect(() => applyVop({ ...SCT, option: 'CFD' }, 'opt_in')).toThrow(/CFDVOO/);
  });

  it('passes a caller-supplied BTF through resolveBtf untouched', () => {
    // Overriding the BTF is how a bank wanting something unusual stays
    // reachable; rewriting its option would defeat that.
    const given = { service_name: 'SCT', scope: 'AT', option: 'CFDVOO', msg_name: 'pain.001' };
    expect(resolveBtf({ bank_key: 'at-sepa', vop: 'opt_in' } as never, given)).toBe(given);
  });

  it('reads the connection mode through resolveBtf', () => {
    expect(resolveBtf({ bank_key: 'at-sepa', vop: 'opt_in' } as never).option).toBe('VOI');
    expect(resolveBtf({ bank_key: 'at-sepa' } as never).option).toBeUndefined();
  });
});

describe('the message version a German BTF names', () => {
  const file = (version: string) => Buffer.from(`<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.${version}"/>`);

  it('is the one of the file, and .09 when the file does not say', () => {
    const de = { bank_key: 'de-sepa' };
    expect(resolveBtf(de)).toMatchObject({ msg_variant: '001', msg_version: '09' });
    expect(resolveBtf(de, undefined, file('001.001.09')).msg_version).toBe('09');
    expect(resolveBtf(de, undefined, file('001.001.03')).msg_version).toBe('03');
  });

  it('stays unsaid where the table leaves it to the file', () => {
    expect(resolveBtf({ bank_key: 'at-sepa' }, undefined, file('001.001.09')).msg_version).toBeUndefined();
  });
});
