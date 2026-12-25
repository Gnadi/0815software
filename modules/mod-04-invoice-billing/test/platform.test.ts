import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { loginModeOf } from '../server/sso.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { buildPlatform, noopPlatform, type InvoiceIssuedInfo, type PayInvoiceInfo, type PlatformHooks } from '../server/platform.js';
import { reconcileOnlinePayments } from '../server/online-payments.js';
import { recordPayment } from '../server/invoices.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { itIs } from './clock.js';

itIs('2026-12-15');

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = {
  name: '0815software GmbH',
  addressLines: ['Beispielgasse 8/15', '1010 Wien', 'Austria'],
  vatId: 'ATU00000000',
  iban: 'AT00 0000 0000 0000 0000',
  bic: 'EXAMPLEX',
};

let db: Database.Database;

async function login(app: Express): Promise<string> {
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

/** Issue a fresh invoice and return its id + admin cookie. */
async function issueInvoice(app: Express): Promise<{ id: number; cookie: string }> {
  const cookie = await login(app);
  const draft = await request(app)
    .post('/api/invoices')
    .set('Cookie', cookie)
    .send({ customer_id: 1, payment_terms_days: 14, lines: [{ description: 'Svc', quantity: 1, unit_price_cents: 10_000, vat_rate: 20 }] });
  await request(app).post(`/api/invoices/${draft.body.id}/finalize`).set('Cookie', cookie).send({}).expect(200);
  return { id: draft.body.id, cookie };
}

async function issueFirstDraft(app: Express): Promise<void> {
  await issueInvoice(app);
}

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
});

describe('platform integration on invoice finalize', () => {
  it('invokes the platform hook with the issued invoice', async () => {
    const calls: InvoiceIssuedInfo[] = [];
    const app = createApp({
      db,
      auth,
      seller,
      platform: {
        ...noopPlatform,
        async invoiceIssued(info) {
          calls.push(info);
        },
      },
    });
    await issueFirstDraft(app);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.number).toMatch(/^INV-\d{4}-\d+$/); // issued number, not a draft
    expect(calls[0]!.totalFormatted).toContain('€');
  });

  it('is a no-op when no platform services are configured (standalone)', async () => {
    // buildPlatform with an empty config returns the shared no-op instance.
    expect(buildPlatform({})).toBe(noopPlatform);
    const app = createApp({ db, auth, seller }); // no platform option → noop
    await issueFirstDraft(app); // must not throw
  });

  it('a failing platform hook never fails the finalize (best-effort)', async () => {
    const app = createApp({
      db,
      auth,
      seller,
      platform: {
        ...noopPlatform,
        async invoiceIssued() {
          throw new Error('notification hub is down');
        },
      },
    });
    // The route swallows hook errors, so finalize still returns 200.
    await issueFirstDraft(app);
  });
});

/**
 * A stand-in for PS-08 with its real shape: create (no charge), confirm (the
 * charge), and a status that can change later — which is the whole point.
 */
function stubPayments(confirmStatus = 'processing') {
  type Intent = { id: number; public_id: string; status: string; amount_minor: number; amount_refunded_minor?: number; checkout_url?: string; key: string };
  const intents = new Map<number, Intent>();
  const calls = { create: [] as PayInvoiceInfo[], confirm: 0, status: 0, recorded: [] as { actor: string; invoiceNumber: string }[] };
  const state = { confirmStatus, page: false, down: false, beforeCreateReturns: null as null | (() => void) };
  const copy = (i: Intent) => ({ id: i.id, public_id: i.public_id, status: i.status, amount_minor: i.amount_minor, amount_refunded_minor: i.amount_refunded_minor ?? 0, ...(i.checkout_url && i.status === 'processing' ? { checkout_url: i.checkout_url } : {}) });
  const hooks: PlatformHooks = {
    ...noopPlatform,
    async createPaymentIntent(info) {
      calls.create.push(info);
      state.beforeCreateReturns?.();
      const existing = [...intents.values()].find((i) => i.key === info.idempotencyKey);
      if (existing) {
        if (existing.amount_minor !== info.amountMinor) throw new Error('409 Idempotency key already used with a different amount');
        return copy(existing);
      }
      const id = intents.size + 1;
      const intent = { id, public_id: `pi_${id}`, status: 'requires_payment', amount_minor: info.amountMinor, key: info.idempotencyKey };
      intents.set(id, intent);
      return copy(intent);
    },
    async confirmPaymentIntent(id) {
      calls.confirm += 1;
      const intent = intents.get(id)!;
      intent.status = state.confirmStatus;
      if (state.page) intent.checkout_url = `https://pay.example/${id}`;
      return copy(intent);
    },
    async cancelPaymentIntent(id) {
      intents.get(id)!.status = 'canceled';
      return copy(intents.get(id)!);
    },
    async paymentRecorded(info) {
      calls.recorded.push(info);
    },
    async paymentIntentStatus(id) {
      calls.status += 1;
      if (state.down) throw new Error('PS-08 is down');
      return copy(intents.get(id)!);
    },
  };
  return { hooks, intents, calls, state, settle: (id: number, status: string) => (intents.get(id)!.status = status) };
}

const paymentsOf = (invoiceId: number) =>
  db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY id').all(invoiceId) as {
    amount_cents: number;
    external_ref: string | null;
    actor: string | null;
  }[];

describe('pay-an-invoice via PS-08', () => {
  it('records the payment when the intent settles synchronously, naming who paid', async () => {
    const ps08 = stubPayments('succeeded');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    const pay = await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect(pay.status).toBe(200);
    expect(pay.body.payment.status).toBe('succeeded');
    expect(pay.body.invoice.payment_status).toBe('paid');
    expect(pay.body.invoice.open_cents).toBe(0);
    expect(paymentsOf(id)).toMatchObject([{ amount_cents: 12_000, external_ref: 'ps08:pi_1', actor: 'admin' }]);
  });

  it('follows a processing intent up: booked exactly once when a later poll sees it succeed', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    const pay = await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect(pay.body.payment.status).toBe('processing');
    expect(pay.body.invoice.payment_status).not.toBe('paid');

    expect(await reconcileOnlinePayments(db, ps08.hooks)).toBe(0); // still processing
    expect(paymentsOf(id)).toHaveLength(0);

    ps08.settle(1, 'succeeded');
    expect(await reconcileOnlinePayments(db, ps08.hooks)).toBe(1);
    // A second poll, two racing ones, and a read: still one payment.
    await Promise.all([reconcileOnlinePayments(db, ps08.hooks), reconcileOnlinePayments(db, ps08.hooks)]);
    const detail = await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.payment_status).toBe('paid');
    expect(paymentsOf(id)).toMatchObject([{ amount_cents: 12_000, external_ref: 'ps08:pi_1', actor: 'admin' }]);
    // On the audit trail once, under the name of who pressed "pay".
    expect(ps08.calls.recorded).toEqual([expect.objectContaining({ actor: 'admin', invoiceNumber: detail.body.number })]);
    // A booked intent is not asked about again.
    const asked = ps08.calls.status;
    await reconcileOnlinePayments(db, ps08.hooks);
    expect(ps08.calls.status).toBe(asked);
  });

  it('settles lazily when the invoice is read, before any tick', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    ps08.settle(1, 'succeeded');
    const detail = await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie).expect(200);
    expect(detail.body.open_cents).toBe(0);
    const listed = await request(app).get(`/api/invoices/${id}/online-payments`).set('Cookie', cookie).expect(200);
    expect(listed.body.online_payments).toMatchObject([{ public_id: 'pi_1', status: 'succeeded', booked: true, started_by: 'admin' }]);
    // The screen offers the link only where PS-08 is wired.
    expect(listed.body.configured).toBe(false);
    expect(buildPlatform({ paymentsUrl: 'http://ps-08.test' }).paymentsConfigured).toBe(true);
  });

  it.each(['failed', 'canceled'])('books nothing for a %s intent, and a retry is a new attempt', async (status) => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    ps08.settle(1, status);
    await reconcileOnlinePayments(db, ps08.hooks);
    await reconcileOnlinePayments(db, ps08.hooks);
    expect(paymentsOf(id)).toHaveLength(0);

    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    expect(ps08.calls.create.map((c) => c.idempotencyKey)).toEqual([
      expect.stringMatching(/:12000:1$/),
      expect.stringMatching(/:12000:2$/),
    ]);
  });

  it('hands out the same payment page again, and a new one once the open amount has changed', async () => {
    const ps08 = stubPayments('processing');
    ps08.state.page = true;
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    const pay = () => request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect((await pay()).body.payment.checkout_url).toBe('https://pay.example/1');
    expect((await pay()).body.payment.checkout_url).toBe('https://pay.example/1');
    expect(ps08.intents.size).toBe(1);

    await request(app).post(`/api/invoices/${id}/payments`).set('Cookie', cookie).send({ date: '2026-07-12', amount_cents: 100 }).expect(201);
    const next = await pay();
    expect(next.body.payment).toMatchObject({ checkout_url: 'https://pay.example/2', status: 'processing' });
    expect(ps08.intents.get(1)!.status).toBe('canceled');
  });

  it('refuses a second payment while one is still processing', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    const again = await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect(again.status).toBe(409);
    expect(ps08.calls.confirm).toBe(1);
  });

  it('after a partial payment by hand, charges what is open under a new key instead of a 409', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    // An attempt for the full amount that went nowhere…
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    ps08.settle(1, 'failed');
    // …then part of it paid by hand.
    await request(app).post(`/api/invoices/${id}/payments`).set('Cookie', cookie).send({ amount_cents: 2_000 }).expect(201);
    expect(paymentsOf(id)).toMatchObject([{ amount_cents: 2_000, actor: 'admin' }]);
    const pay = await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect(pay.status).toBe(200);
    expect(ps08.calls.create.at(-1)!.amountMinor).toBe(10_000);
    expect(ps08.calls.create.at(-1)!.idempotencyKey).not.toBe(ps08.calls.create[0]!.idempotencyKey);
  });

  it('takes back what PS-08 refunded, once per refund, and what was already taken back by hand is not taken twice', async () => {
    const ps08 = stubPayments('succeeded');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    const intent = ps08.intents.get(1)!;
    const paid = async () => (await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie).expect(200)).body;
    const later = (hours: number) => reconcileOnlinePayments(db, ps08.hooks, { now: new Date(Date.now() + hours * 3_600_000) });

    // Asked a moment ago: not again on every tick.
    const asked = ps08.calls.status;
    await reconcileOnlinePayments(db, ps08.hooks);
    expect(ps08.calls.status).toBe(asked);

    Object.assign(intent, { status: 'partially_refunded', amount_refunded_minor: 2_000 });
    await later(7);
    await later(7);
    expect(await paid()).toMatchObject({ paid_cents: 10_000, open_cents: 2_000, payment_status: 'partially_paid' });

    const payment = (await paid()).payments[0];
    await request(app).post(`/api/invoices/${id}/payments/${payment.id}/reversals`).set('Cookie', cookie)
      .send({ kind: 'returned', amount_cents: 3_000, reason: 'Gutschrift an Kunde' }).expect(201);
    Object.assign(intent, { status: 'refunded', amount_refunded_minor: 12_000 });
    await later(7);
    const after = await paid();
    expect(after).toMatchObject({ paid_cents: 0, open_cents: 12_000, payment_status: 'unpaid' });
    expect(after.payments[0].reversals.map((r: { amount_cents: number; actor: string }) => [r.amount_cents, r.actor])).toEqual([
      [2_000, 'refund in PS-08'], [3_000, 'admin'], [7_000, 'refund in PS-08'],
    ]);
  });

  it('refuses before charging when the open amount changes while PS-08 answers', async () => {
    const ps08 = stubPayments('succeeded');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    ps08.state.beforeCreateReturns = () => {
      ps08.state.beforeCreateReturns = null;
      recordPayment(db, id, { date: '2026-01-01', amountCents: 500, note: 'typed in meanwhile' });
    };
    const pay = await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie);
    expect(pay.status).toBe(409);
    expect(ps08.calls.confirm).toBe(0); // nothing was charged
    expect(paymentsOf(id)).toHaveLength(1);
  });

  it('parks a captured payment the invoice can no longer take, rather than overpaying', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    recordPayment(db, id, { date: '2026-01-01', amountCents: 12_000, note: 'paid by transfer' });
    ps08.settle(1, 'succeeded');
    await reconcileOnlinePayments(db, ps08.hooks);
    expect(paymentsOf(id)).toHaveLength(1);
    const listed = await request(app).get(`/api/invoices/${id}/online-payments`).set('Cookie', cookie).expect(200);
    expect(listed.body.online_payments[0]).toMatchObject({ booked: false, problem: expect.stringContaining('exceeds the open amount') });
    // Parked: not asked about again every minute.
    const asked = ps08.calls.status;
    await reconcileOnlinePayments(db, ps08.hooks);
    expect(ps08.calls.status).toBe(asked);
  });

  it('a PS-08 outage during a poll fails nothing and is asked again later', async () => {
    const ps08 = stubPayments('processing');
    const app = createApp({ db, auth, seller, platform: ps08.hooks });
    const { id, cookie } = await issueInvoice(app);
    await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie).expect(200);
    ps08.settle(1, 'succeeded');
    ps08.state.down = true;
    await expect(reconcileOnlinePayments(db, ps08.hooks)).resolves.toBe(0);
    await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie).expect(200);
    ps08.state.down = false;
    expect(await reconcileOnlinePayments(db, ps08.hooks)).toBe(1);
    expect(paymentsOf(id)).toHaveLength(1);
  });

  it('returns 501 when Payments is not configured, and starts nothing', async () => {
    const app = createApp({ db, auth, seller }); // noop platform
    const { id, cookie } = await issueInvoice(app);
    expect((await request(app).post(`/api/invoices/${id}/pay`).set('Cookie', cookie)).status).toBe(501);
    expect(db.prepare('SELECT COUNT(*) AS n FROM online_payments').get()).toEqual({ n: 0 });
  });

  it('the PS-08 client creates without charging, then confirms, then reads by intent id', async () => {
    const seen: { method: string; url: string; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        const status = req.url === '/api/intents' ? 'requires_payment' : 'processing';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 7, public_id: 'pi_x', status, amount_minor: 100 }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const hooks = buildPlatform({ paymentsUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceToken: 't' });
      await hooks.createPaymentIntent({ number: 'INV-1', amountMinor: 100, currency: 'EUR', idempotencyKey: 'invoice:INV-1:100:1' });
      await hooks.confirmPaymentIntent(7);
      expect(await hooks.paymentIntentStatus(7)).toEqual({ id: 7, public_id: 'pi_x', status: 'processing', amount_minor: 100 });
      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /api/intents', 'POST /api/intents/7/confirm', 'GET /api/intents/7']);
      expect(seen[0]!.body).toEqual({ reference: 'invoice:INV-1', amount_minor: 100, currency: 'EUR', idempotency_key: 'invoice:INV-1:100:1' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('invoice numbering via PS-10', () => {
  it('uses the number from PS-10 when configured', async () => {
    const app = createApp({
      db,
      auth,
      seller,
      platform: {
        ...noopPlatform,
        async nextInvoiceNumber() {
          return 'INV-CUSTOM-0007';
        },
      },
    });
    const { id, cookie } = await issueInvoice(app);
    const detail = await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie);
    expect(detail.body.number).toBe('INV-CUSTOM-0007');
  });

  it('falls back to the local gapless counter when PS-10 is unconfigured', async () => {
    const app = createApp({ db, auth, seller }); // noop
    const { id, cookie } = await issueInvoice(app);
    const detail = await request(app).get(`/api/invoices/${id}`).set('Cookie', cookie);
    expect(detail.body.number).toMatch(/^INV-\d{4}-\d{4}$/);
  });
});


describe('SSO login-exchange', () => {
  it('tells the login form which credentials this deployment accepts', async () => {
    // Public on purpose: the form reads it before anyone is signed in.
    await request(createApp({ db, auth, seller }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: false, defaultCredentials: false });
    await request(createApp({ db, auth, seller, loginMode: { sso: true, org: 'acme' } }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: true, org: 'acme', defaultCredentials: false });
  });

  it('reads the login mode off the same config the verifier switches on', () => {
    expect(loginModeOf({})).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001' })).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001', identityOrg: 'acme' })).toEqual({
      sso: true,
      org: 'acme',
    });
  });

  it('lets PS-01 decide the login, bypassing local credentials', async () => {
    // The injected verifier stands in for a configured PS-01: it approves
    // despite a wrong local password, so the module must still issue a session.
    const app = createApp({ db, auth, seller, verifyLogin: async () => ({ ok: true, actor: 'ada@acme.test', access: 'manage', recoveryCodes: null, identityToken: 'ps01-session', permissions: [] }) });
    await request(app).post('/api/login').send({ username: 'admin', password: 'wrong-password' }).expect(200);
  });

  it('rejects when PS-01 rejects, even with correct local credentials', async () => {
    const app = createApp({ db, auth, seller, verifyLogin: async () => ({ ok: false, reason: 'rejected' }) });
    await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(401);
  });

  it('falls back to local credentials when SSO is unconfigured (null)', async () => {
    const app = createApp({ db, auth, seller, verifyLogin: async () => null });
    await request(app).post('/api/login').send({ username: 'admin', password: 'nope' }).expect(401);
    await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(200);
  });
});

describe('who issued this invoice', () => {
  it('reaches the audit trail as the PS-01 identity, not "admin"', async () => {
    const actors: string[] = [];
    const app = createApp({
      db,
      auth,
      seller,
      verifyLogin: async () => ({ ok: true, actor: 'ada@acme.test', access: 'manage', recoveryCodes: null, identityToken: 'ps01-session', permissions: [] }),
      platform: {
        ...noopPlatform,
        async invoiceIssued(info) {
          actors.push(info.actor);
        },
      },
    });
    const login = await request(app).post('/api/login').send({ username: 'x', password: 'y' }).expect(200);
    const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;

    const draft = await request(app)
      .post('/api/invoices')
      .set('Cookie', cookie)
      .send({ customer_id: 1, lines: [{ description: 'Work', quantity: 1, unit_price_cents: 10_000, vat_rate: 20 }] });
    expect(draft.status).toBe(201);
    await request(app).post(`/api/invoices/${draft.body.id}/finalize`).set('Cookie', cookie).expect(200);

    expect(actors).toEqual(['ada@acme.test']);
  });
});

// ── What leaves at issue, through stand-ins for PS-03 and PS-06 ─────────

/** A German seller with everything an XRechnung needs. */
const germanSeller: SellerConfig = {
  name: 'Beispiel GmbH',
  addressLines: ['Hauptstraße 1', '80331 München', 'Deutschland'],
  vatId: 'DE123456789',
  iban: 'DE02 1203 0000 0000 2020 51',
  bic: 'BYLADEM1001',
  contactName: 'Erika Mustermann',
  phone: '+49 89 123456',
  email: 'rechnung@beispiel.de',
};

/** PS-06 objects and PS-03 messages, as the clients send them. */
async function standIns() {
  const puts: { key: string; content_type?: string; content: Buffer; retain_until?: string }[] = [];
  const sends: { to: string; body: string }[] = [];
  const buckets = new Set<string>();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      const object = /^\/api\/objects\/invoices\/([^/]+)$/.exec(req.url ?? '');
      if (req.method === 'POST' && req.url === '/api/buckets') {
        const known = buckets.has(body.name!);
        buckets.add(body.name!);
        res.writeHead(known ? 409 : 201, { 'Content-Type': 'application/json' }).end(JSON.stringify(known ? { error: 'exists' } : { name: body.name, created_at: 'now' }));
      } else if (object && !buckets.has('invoices')) {
        // What PS-06 answers: objects live in a bucket somebody made.
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Bucket not found' }));
      } else if (req.method === 'PUT' && object) {
        puts.push({ key: decodeURIComponent(object[1]!), content_type: body.content_type, content: Buffer.from(body.content_base64!, 'base64'), retain_until: body.retain_until });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ bucket: 'invoices', key: object[1], retain_until: body.retain_until }));
      } else if (req.method === 'POST' && req.url === '/api/send') {
        sends.push({ to: body.to!, body: body.body! });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: { id: '1', channel: body.channel, status: 'queued' } }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, puts, sends, buckets, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe('what goes out at issue', () => {
  it('archives what the customer receives — its XRechnung, as every download serves it — and claims no attachment', async () => {
    const stub = await standIns();
    try {
      const own = openDb(':memory:');
      const app = createApp({ db: own, auth, seller: germanSeller, platform: buildPlatform({ notificationUrl: stub.url, filesUrl: stub.url, serviceToken: 't' }) });
      const cookie = await login(app);
      const issue = async (customer: object): Promise<number> => {
        const c = await request(app).post('/api/customers').set('Cookie', cookie).send(customer).expect(201);
        const d = await request(app).post('/api/invoices').set('Cookie', cookie)
          .send({ customer_id: c.body.id, lines: [{ description: 'Beratung', quantity: 2, unit: 'HUR', unit_price_cents: 9500, vat_rate: 19 }] });
        await request(app).post(`/api/invoices/${d.body.id}/finalize`).set('Cookie', cookie).send({ issue_date: '2026-10-21' }).expect(200);
        return d.body.id as number;
      };
      const kunde = { name: 'Kunde AG', email: 'ap@kunde.de', address: 'Kundenweg 5\n10115 Berlin', country_code: 'DE', buyer_reference: 'PO-1' };

      const xr = await issue({ ...kunde, einvoice_format: 'xrechnung' });
      const stored = own.prepare('SELECT filename, content FROM issued_documents WHERE invoice_id = ?').get(xr) as { filename: string; content: Buffer };
      expect(stub.puts[0]).toMatchObject({ key: stored.filename, content_type: 'application/xml; charset=utf-8' });
      expect(stub.puts[0]!.content.equals(stored.content)).toBe(true);
      // A German voucher: eight years from the end of the year on it, and PS-06's answer is what is written down.
      expect(stub.puts[0]!.retain_until).toBe('2034-12-31');
      expect(own.prepare('SELECT retain_until FROM archive_deliveries').pluck().all()).toEqual(['2034-12-31']);
      const download = await request(app).get(`/api/invoices/${xr}/xrechnung.xml`).set('Cookie', cookie).expect(200);
      expect(download.text).toBe(stub.puts[0]!.content.toString('utf8'));

      const plain = await issue({ ...kunde, name: 'Privatkundin', einvoice_format: 'none' });
      const number = (own.prepare('SELECT number FROM invoices WHERE id = ?').get(plain) as { number: string }).number;
      expect(stub.puts[1]).toMatchObject({ key: `${number}.pdf`, content_type: 'application/pdf' });
      expect(own.prepare('SELECT format, content FROM issued_documents WHERE invoice_id = ?').all(plain)).toEqual([{ format: 'pdf', content: stub.puts[1]!.content }]);

      expect(stub.sends).toHaveLength(2);
      for (const sent of stub.sends) {
        expect(sent.body).toContain('has been issued');
        expect(sent.body).not.toContain('attached');
      }
    } finally {
      await stub.close();
    }
  });
});

describe('handing a payment run to PS-12', () => {
  it('names the person who sent it, beside the service token', async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        bodies.push(JSON.parse(raw) as Record<string, unknown>);
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ public_id: 'ord_1', status: 'accepted', message: null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const hooks = buildPlatform({ bankingUrl: url, serviceToken: 't' });
      await hooks.submitPaymentRun({ messageId: 'M1', xml: '<Document/>', actor: 'jane' });
      expect(bodies[0]).toMatchObject({ connection: 'main', idempotency_key: 'payment-run:M1', actor: 'jane' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('reading bookings from PS-12', () => {
  it('walks every page, so a booking past the first page is not missed', async () => {
    const all = Array.from({ length: 450 }, (_, i) => ({
      account_iban: 'AT611904300234573201',
      account_servicer_ref: `ref-${i}`,
      booking_date: '2026-08-15',
      amount: '10.00',
      amount_hundredths: 1000,
      currency: 'EUR',
      credit: true,
      reversal: false,
      seq: i,
      end_to_end_id: null,
    }));
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      const url = new URL(req.url!, 'http://x');
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('offset') ?? 0);
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ entries: all.slice(offset, offset + limit), total: all.length, limit, offset }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const hooks = buildPlatform({ bankingUrl: url, serviceToken: 't' });
      const bookings = await hooks.fetchBankBookings({ from: '2026-08-01' });
      expect(bookings).toHaveLength(450);
      expect(new Set(bookings!.map((b) => b.key)).size).toBe(450);
      expect(asked).toHaveLength(3);
      expect(asked.every((u) => u.includes('limit=200'))).toBe(true);
      expect(await hooks.fetchBankBookings({ limit: 250 })).toHaveLength(250);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
