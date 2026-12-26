import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { bmdExport, datevExport, defaultSettings, writeSettings } from '../server/accounting-export.js';
import type { AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { dunningOverview } from '../server/dunning.js';
import { DomainError, customerLedger, listInvoices } from '../server/invoices.js';
import { noopPlatform, type PlatformHooks } from '../server/platform.js';
import type { BankBooking } from '../shared/matching.js';
import { itIs } from './clock.js';

itIs('2026-12-15');

/**
 * Taking a payment back: a mistyped amount, a payment on the wrong invoice, a
 * returned direct debit. The payment never changes; a reversal stands beside
 * it, and everything derived from payments counts both.
 */
const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 's'.repeat(32), ttlHours: 12, secureCookie: false };
const seller = { name: 'Muster GmbH', addressLines: ['Weg 1', '1010 Wien'], country: 'AT', vatId: 'ATU12345678', iban: 'AT611904300234573201', bic: 'BKAUATWW' };

let db: Database.Database;
let app: Express;
let cookie: string;
let bookings: BankBooking[];
let audited: { kind: string; reason: string; actor: string; totalFormatted: string }[];

beforeEach(async () => {
  bookings = [];
  audited = [];
  db = openDb(':memory:');
  const platform: PlatformHooks = {
    ...noopPlatform,
    async fetchBankBookings() { return [...bookings]; },
    async paymentReversed(info) { audited.push(info); },
  };
  app = createApp({ db, auth, seller, platform });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const post = (path: string, body: object) => request(app).post(path).set('Cookie', cookie).send(body);
const get = (path: string) => request(app).get(path).set('Cookie', cookie);

/** A sent invoice over 120.00, issued 2026-08-01 and due 2026-08-15. */
async function sentInvoice(name = 'Kunde GmbH'): Promise<{ id: number; number: string; customer_id: number }> {
  const customer = await post('/api/customers', { name, address: 'Hauptplatz 1\n8010 Graz' }).expect(201);
  const draft = await post('/api/invoices', {
    customer_id: customer.body.id,
    payment_terms_days: 14,
    lines: [{ description: 'Beratung', quantity: 1, unit_price_cents: 10_000, vat_rate: 20 }],
  }).expect(201);
  return (await post(`/api/invoices/${draft.body.id}/finalize`, { issue_date: '2026-08-01' }).expect(200)).body;
}
async function pay(id: number, cents: number, date = '2026-08-10'): Promise<number> {
  const res = await post(`/api/invoices/${id}/payments`, { amount_cents: cents, date }).expect(201);
  return res.body.payments.at(-1).id as number;
}

describe('a payment taken back', () => {
  it('opens the invoice again everywhere the open amount is shown', async () => {
    const inv = await sentInvoice();
    const paymentId = await pay(inv.id, 12_000);
    expect(dunningOverview(db, '2026-12-01').some((r) => r.invoice_id === inv.id)).toBe(false);

    const res = await post(`/api/invoices/${inv.id}/payments/${paymentId}/reversals`, { kind: 'returned', date: '2026-08-20', reason: 'Lastschrift zurückgegeben' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ paid_cents: 0, open_cents: 12_000, payment_status: 'unpaid', status: 'sent' });
    // The payment stands as it was, with the reversal and its person beside it.
    expect(res.body.payments).toMatchObject([
      { id: paymentId, amount_cents: 12_000, reversals: [{ kind: 'returned', date: '2026-08-20', amount_cents: 12_000, reason: 'Lastschrift zurückgegeben', actor: 'admin' }] },
    ]);
    expect(listInvoices(db).find((r) => r.id === inv.id)).toMatchObject({ open_cents: 12_000, payment_status: 'unpaid' });
    expect(dunningOverview(db, '2026-12-01').find((r) => r.invoice_id === inv.id)).toMatchObject({ open_cents: 12_000 });
    const ledger = customerLedger(db, inv.customer_id);
    expect(ledger.entries.map((e) => [e.date, e.type, e.amount_cents, e.balance_cents])).toEqual([
      ['2026-08-01', 'invoice', 12_000, 12_000],
      ['2026-08-10', 'payment', -12_000, 0],
      ['2026-08-20', 'payment_reversal', 12_000, 12_000],
    ]);
    expect(db.prepare('SELECT paid_cents, outstanding_cents FROM report_invoices WHERE invoice_number = ?').get(inv.number)).toEqual({ paid_cents: 0, outstanding_cents: 12_000 });
    expect(db.prepare('SELECT amount_cents, reversed_cents FROM report_payments').all()).toEqual([{ amount_cents: 12_000, reversed_cents: 12_000 }]);
    expect(audited).toMatchObject([{ kind: 'returned', reason: 'Lastschrift zurückgegeben', actor: 'admin' }]);
    // And it can be paid.
    await pay(inv.id, 12_000, '2026-08-25');
    expect((await get(`/api/invoices/${inv.id}`)).body.payment_status).toBe('paid');
  });

  it('takes back part of it, never more than is left', async () => {
    const inv = await sentInvoice();
    const paymentId = await pay(inv.id, 12_000);
    const url = `/api/invoices/${inv.id}/payments/${paymentId}/reversals`;
    await post(url, { kind: 'correction', amount_cents: 2_000, date: '2026-08-10', reason: 'Tippfehler' }).expect(201);
    expect((await post(url, { kind: 'correction', amount_cents: 10_001, date: '2026-08-10', reason: 'x' })).body.details).toMatchObject([{ field: 'amount_cents' }]);
    const rest = await post(url, { kind: 'correction', date: '2026-08-10', reason: 'falsche Rechnung' }).expect(201);
    expect(rest.body.paid_cents).toBe(0);
    expect((await post(url, { kind: 'correction', date: '2026-08-10', reason: 'nochmal' })).status).toBe(409);
  });

  it('wants to know what happened, why, and a day that is possible', async () => {
    const inv = await sentInvoice();
    const other = await sentInvoice('Andere GmbH');
    const paymentId = await pay(inv.id, 5_000);
    const url = `/api/invoices/${inv.id}/payments/${paymentId}/reversals`;
    const bad = await post(url, { amount_cents: 0, date: '2026-08-20' });
    expect(bad.status).toBe(422);
    expect(bad.body.details.map((d: { field: string }) => d.field)).toEqual(['kind', 'amount_cents', 'reason']);
    expect((await post(url, { kind: 'returned', date: '2026-08-09', reason: 'x' })).body.details).toMatchObject([{ field: 'date' }]);
    // A payment of another invoice is not found under this one.
    expect((await post(`/api/invoices/${other.id}/payments/${paymentId}/reversals`, { kind: 'correction', reason: 'x' })).status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM payment_reversals').get()).toEqual({ n: 0 });
  });

  it('works on a cancelled invoice, where the money most often goes back', async () => {
    const inv = await sentInvoice();
    const paymentId = await pay(inv.id, 5_000);
    await post(`/api/invoices/${inv.id}/cancel`, { reason: 'Storniert' }).expect(200);
    await post(`/api/invoices/${inv.id}/payments/${paymentId}/reversals`, { kind: 'returned', reason: 'Rücküberweisung' }).expect(201);
    expect(customerLedger(db, inv.customer_id).balance_cents).toBe(0);
  });

  it('reaches the DATEV export as the reverse booking on its own day', async () => {
    const inv = await sentInvoice();
    const paymentId = await pay(inv.id, 12_000);
    await post(`/api/invoices/${inv.id}/payments/${paymentId}/reversals`, { kind: 'returned', date: '2026-08-20', amount_cents: 2_000, reason: 'R-Transaktion' }).expect(201);
    const s = defaultSettings();
    writeSettings(db, { ...s, datev: { ...s.datev, consultant_number: 1234567, client_number: 1, bank_account: 1200, revenue: { ...s.datev.revenue, S20: { account: 8315 } } } });
    const rows = new TextDecoder('windows-1252')
      .decode(datevExport(db, { from: '2026-08-01', to: '2026-08-31' }, { payments: true }).content)
      .split('\r\n').slice(2, -1).map((r) => r.split(';'));
    const pick = (r: string[]) => [r[0], r[1], r[6], r[7], r[9]];
    expect(rows.slice(1).map(pick)).toEqual([
      ['120,00', '"S"', '1200', '10001', '1008'],
      ['20,00', '"H"', '1200', '10001', '2008'],
    ]);
  });
});

describe('a payment recorded from a bank booking', () => {
  const booking = (over: Partial<BankBooking>): BankBooking => ({
    key: 'AT61|REF-1', amount_text: '120.00', amount_cents: 12_000, currency: 'EUR', credit: true, reversal: false,
    booking_date: '2026-08-15', counterparty_name: 'Kunde GmbH', counterparty_iban: null, remittance: null,
    creditor_reference: null, end_to_end_id: null, batch_count: null, ...over,
  });
  const apply = (invoiceId: number) => post('/api/receivables/apply', { applications: [{ booking_key: 'AT61|REF-1', booking_amount_cents: 12_000, invoice_id: invoiceId, amount_cents: 12_000, date: '2026-08-15' }] });

  it('put on the wrong invoice, is offered again once corrected — for the right one or the same', async () => {
    const wrong = await sentInvoice('Falsch GmbH');
    const right = await sentInvoice('Richtig GmbH');
    bookings.push(booking({ remittance: right.number }));
    await apply(wrong.id);
    const paid = (await get(`/api/invoices/${wrong.id}`)).body.payments[0];
    expect(paid.amount_cents).toBe(12_000);
    expect((await get('/api/receivables/suggestions')).body.proposals).toEqual([]);

    await post(`/api/invoices/${wrong.id}/payments/${paid.id}/reversals`, { kind: 'correction', date: '2026-08-15', reason: 'falsche Rechnung' }).expect(201);
    expect((await get('/api/receivables/suggestions')).body.proposals).toMatchObject([{ invoice: { id: right.id } }]);
    await apply(wrong.id); // the very same place again is allowed too …
    expect((await get(`/api/invoices/${wrong.id}`)).body.paid_cents).toBe(12_000);
    await apply(wrong.id); // … but still only once
    await apply(right.id);
    expect((await get(`/api/invoices/${wrong.id}`)).body.payments).toHaveLength(2);
    expect((await get(`/api/invoices/${right.id}`)).body.paid_cents).toBe(0);
  });

  it('that went back stays used up: the money did arrive', async () => {
    const inv = await sentInvoice();
    bookings.push(booking({ remittance: inv.number }));
    await apply(inv.id);
    const paid = (await get(`/api/invoices/${inv.id}`)).body.payments[0];
    await post(`/api/invoices/${inv.id}/payments/${paid.id}/reversals`, { kind: 'returned', reason: 'Rücklastschrift' }).expect(201);
    expect((await get('/api/receivables/suggestions')).body.proposals).toEqual([]);
  });

  it('and a reversal on the account is listed, so somebody takes the payment back', async () => {
    bookings.push(booking({ key: 'AT61|REF-2', reversal: true }));
    const res = (await get('/api/receivables/suggestions')).body;
    expect(res.proposals).toEqual([]);
    expect(res.unmatched).toMatchObject([{ why: 'reversal', booking: { key: 'AT61|REF-2' } }]);
  });
});

describe('what an invoice needs before it is sent', () => {
  const line = (cents: number, vat = 20) => [{ description: 'Leistung', quantity: 1, unit_price_cents: cents, vat_rate: vat }];
  async function draft(customer: object, body: object): Promise<number> {
    const c = await post('/api/customers', { name: 'Kunde GmbH', ...customer }).expect(201);
    return (await post('/api/invoices', { customer_id: c.body.id, payment_terms_days: 14, ...body }).expect(201)).body.id;
  }
  const send = (id: number) => post(`/api/invoices/${id}/finalize`, {});

  it('an exempt invoice names its legal ground, any other category stands on its own', async () => {
    const address = 'Ring 5\n1010 Wien';
    const exempt = await draft({ address }, { lines: line(10_000, 0), tax_exemption_category: 'E' });
    expect((await send(exempt)).body.details).toMatchObject([{ field: 'tax_exemption_reason' }]);
    const ground = await draft({ address }, { lines: line(10_000, 0), tax_exemption_category: 'E', tax_exemption_reason: 'Steuerfrei nach § 6 Abs. 1 Z 27 UStG' });
    expect((await send(ground)).status).toBe(200);
    expect((await send(await draft({ address }, { lines: line(10_000, 0), tax_exemption_category: 'G' }))).status).toBe(200);
  });

  it('names its recipient with an address, except up to 400 € in Austria', async () => {
    const refused = await send(await draft({}, { lines: line(40_000) }));
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject([{ field: 'customer.address' }]);
    // 333.33 net + 66.67 VAT = 400.00: still a Kleinbetragsrechnung.
    expect((await send(await draft({}, { lines: line(33_333) }))).status).toBe(200);
    // Not for reverse charge, where the recipient owes the tax.
    expect((await send(await draft({}, { lines: line(10_000, 0), tax_exemption_category: 'AE' }))).status).toBe(422);
  });

  it('prints the address kept in fields, with the country only when it is another one', async () => {
    const pdf = async (customer: object) => {
      const id = await draft(customer, { lines: line(50_000) });
      expect((await send(id)).status).toBe(200);
      return ((await get(`/api/invoices/${id}/pdf`).buffer(true)).body as Buffer).toString('latin1');
    };
    const abroad = await pdf({ street: 'Kundenweg 5', postcode: '10115', city: 'Berlin', country_code: 'DE' });
    expect(abroad).toContain('(Kundenweg 5)');
    expect(abroad).toContain('(10115 Berlin)');
    expect(abroad).toContain('(DEUTSCHLAND)');
    const home = await pdf({ street: 'Ring 5', postcode: '1010', city: 'Wien', country_code: 'AT' });
    expect(home).toContain('(1010 Wien)');
    expect(home).not.toContain('STERREICH');
  });
});

describe('0 % revenue in the bookkeeping export', () => {
  async function issue(customer: object, body: object): Promise<void> {
    const c = await post('/api/customers', { name: 'K', address: 'Weg 1', ...customer }).expect(201);
    const d = await post('/api/invoices', {
      customer_id: c.body.id, payment_terms_days: 14, ...body,
      lines: [{ description: 'Leistung', quantity: 1, unit_price_cents: 10_000, vat_rate: 0 }],
    }).expect(201);
    await post(`/api/invoices/${d.body.id}/finalize`, { issue_date: '2026-08-01' }).expect(200);
  }

  it('is split by where the customer sits and by the legal ground', async () => {
    const german = { ...seller, vatId: 'DE123456789', country: 'DE', addressLines: ['Weg 1', '10115 Berlin'] };
    app = createApp({ db, auth, seller: german, platform: noopPlatform });
    await issue({ country_code: 'DE', vat_id: 'DE987654321' }, { tax_exemption_category: 'AE' }); // § 13b, subcontractor at home
    await issue({ country_code: 'AT', vat_id: 'ATU12345678' }, { tax_exemption_category: 'AE' });
    await issue({ country_code: 'CH' }, { tax_exemption_category: 'AE' });
    await issue({ country_code: 'DE' }, { tax_exemption_category: 'E', tax_exemption_reason: 'Steuerfrei gemäß § 19 Abs. 1 UStG (Kleinunternehmer)' });
    await issue({ country_code: 'DE' }, { tax_exemption_category: 'E', tax_exemption_reason: 'Steuerfrei nach § 4 Nr. 14 UStG' });
    const s = defaultSettings();
    writeSettings(db, { ...s, datev: { ...s.datev, consultant_number: 1234567, client_number: 1 } });
    const period = { from: '2026-08-01', to: '2026-08-31' };
    const rows = new TextDecoder('windows-1252').decode(datevExport(db, period).content).split('\r\n').slice(2, -1).map((r) => r.split(';'));
    expect(rows.map((r) => [r[7], r[39]])).toEqual([
      ['8337', ''], // at home: the VAT id would put it into the EC sales list
      ['8336', '"ATU12345678"'],
      ['8338', ''],
      ['8192', ''],
      ['8100', ''],
    ]);
    // BMD has no suggestion for any of them: it asks instead of guessing.
    try {
      bmdExport(db, period);
      expect.unreachable();
    } catch (err) {
      const fields = ((err as DomainError).details as { field: string }[]).map((d) => d.field).join(' ');
      for (const key of ['AEI', 'AED', 'KU']) expect(fields).toContain(`bmd.revenue.${key}`);
    }
  });
});
