import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { cancelInvoice, createDraft, finalizeInvoice, invoiceDetail, listInvoices, listInvoicesPage, recordPayment } from '../server/invoices.js';
import { openInvoices } from '../server/receivables.js';
import { issueCreditNote } from '../server/credit-notes.js';
import type { AuthConfig } from '../server/auth.js';
import type { BillRow, InvoiceRow } from '../shared/types.js';

/**
 * The invoice and bill lists are paged in SQL (`?limit=&offset=`), and their
 * derived columns — status, open amount, overdue — are derived in SQL too, so
 * a filter on them runs before LIMIT. What is pinned here: the page sizes, a
 * `total` that counts every match, a stable order across pages, and that the
 * SQL derivation agrees with the JS one (`invoiceDetail`) to the cent.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const seller = { name: 'Beispiel GmbH', addressLines: ['Ring 1', '1010 Wien'], vatId: 'ATU00000000', iban: 'AT611904300234573201', bic: 'BKAUATWW', email: 'office@example.at' };
const TODAY = '2026-06-30';

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth, seller });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

function customer(name: string): number {
  return Number(db.prepare("INSERT INTO customers (name, created_at) VALUES (?, '2026-01-01T00:00:00Z')").run(name).lastInsertRowid);
}

function invoice(customerId: number, lines: { q: number; p: number; r: number }[], issue?: string): number {
  const id = createDraft(db, {
    customerId,
    paymentTermsDays: 14,
    note: null,
    taxExemptionCategory: lines.some((l) => l.r === 0) ? 'AE' : null,
    lines: lines.map((l) => ({ description: 'Work', quantity: l.q, unitPriceCents: l.p, vatRate: l.r })),
  });
  if (issue) finalizeInvoice(db, id, issue);
  return id;
}

async function get(path: string): Promise<request.Response> {
  return request(app).get(path).set('Cookie', cookie);
}

describe('GET /api/invoices paging', () => {
  it('returns 50 by default with the total, and slices with limit/offset in a stable order', async () => {
    const c = customer('Kunde AG');
    for (let i = 0; i < 60; i++) invoice(c, [{ q: 1, p: 100 + i, r: 20 }], i % 2 === 0 ? '2026-06-01' : undefined);
    const first = await get('/api/invoices');
    expect(first.status).toBe(200);
    expect(first.body.invoices).toHaveLength(50);
    expect(first.body).toMatchObject({ total: 60, limit: 50, offset: 0 });

    const seen: number[] = [];
    for (let offset = 0; offset < 60; offset += 7) {
      const page = await get(`/api/invoices?limit=7&offset=${offset}`);
      expect(page.body.total).toBe(60);
      seen.push(...(page.body.invoices as InvoiceRow[]).map((r) => r.id));
    }
    expect(seen).toEqual(listInvoices(db).map((r) => r.id));
    expect(new Set(seen).size).toBe(60);
  });

  it('applies search and derived filters before the page, so total counts every match', async () => {
    const a = customer('Alpha GmbH');
    const b = customer('Beta KG');
    for (let i = 0; i < 5; i++) invoice(a, [{ q: 1, p: 1000, r: 20 }], '2026-05-01');
    for (let i = 0; i < 3; i++) invoice(b, [{ q: 1, p: 1000, r: 20 }], '2026-05-01');
    // Pay two of Alpha's in full: they become "paid", the rest stay "sent" and overdue.
    const alpha = listInvoices(db, { search: 'Alpha' }).map((r) => r.id);
    for (const id of alpha.slice(0, 2)) recordPayment(db, id, { date: '2026-05-10', amountCents: 1200, note: null });

    const search = await get('/api/invoices?search=Alpha&limit=2');
    expect(search.body.invoices).toHaveLength(2);
    expect(search.body.total).toBe(5);

    const paid = await get('/api/invoices?status=paid&limit=1');
    expect(paid.body.invoices).toHaveLength(1);
    expect(paid.body.total).toBe(2);

    const overdue = await get('/api/invoices?overdue=1&limit=50');
    expect(overdue.body.total).toBe(6);
    expect((overdue.body.invoices as InvoiceRow[]).every((r) => r.overdue)).toBe(true);
  });

  it('refuses a limit above 200, a negative offset and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=abc', 'offset=-1', 'offset=2.5', 'limit=1&limit=2']) {
      const res = await get(`/api/invoices?${q}`);
      expect(res.status, q).toBe(422);
    }
    expect((await get('/api/invoices?limit=200')).status).toBe(200);
  });

  it('derives amounts only for the invoices it needs, and pages every filter as filtering the whole list would', () => {
    const states = ['draft', 'open', 'paid', 'part', 'overdue', 'cancelled', 'credited'] as const;
    for (let i = 0; i < 35; i++) {
      const state = states[i % states.length]!;
      const c = customer(`${i % 2 ? 'Holz' : 'Stahl'} ${i}`);
      const id = invoice(c, [{ q: 1, p: 1000 + i, r: 20 }], state === 'draft' ? undefined : state === 'overdue' ? '2026-05-01' : '2026-06-20');
      const gross = invoiceDetail(db, id, TODAY).gross_cents;
      if (state === 'paid') recordPayment(db, id, { date: '2026-06-21', amountCents: gross, note: null });
      if (state === 'part') recordPayment(db, id, { date: '2026-06-21', amountCents: 100, note: null });
      if (state === 'cancelled') cancelInvoice(db, id, 'x', undefined, 'admin');
      if (state === 'credited') issueCreditNote(db, id, { issueDate: '2026-06-22', reason: 'x', lines: [{ description: 'x', quantity: 1, unitPriceCents: 1000 + i, vatRate: 20 }] }, 'admin');
    }
    const all = listInvoices(db, {}, TODAY);
    expect(all).toHaveLength(35);
    for (const status of [undefined, 'draft', 'sent', 'paid', 'cancelled'] as const) {
      for (const search of [undefined, 'holz', 'INV-2026-000']) {
        for (const overdueOnly of [false, true]) {
          const expected = all.filter(
            (r) =>
              (!status || r.status === status) &&
              (!overdueOnly || r.overdue) &&
              (!search || r.customer_name.toLowerCase().includes(search.toLowerCase()) || (r.number ?? '').toLowerCase().includes(search.toLowerCase())),
          );
          const opts = { status, search, overdueOnly };
          expect(listInvoices(db, opts, TODAY), JSON.stringify(opts)).toEqual(expected);
          for (const offset of [0, 3, 100]) {
            expect(listInvoicesPage(db, opts, { limit: 4, offset }, TODAY), JSON.stringify({ ...opts, offset })).toEqual({ rows: expected.slice(offset, offset + 4), total: expected.length });
          }
        }
      }
    }
    // What the bank reconciliation matches against, held to the detail screen.
    const open = all.map((r) => invoiceDetail(db, r.id, TODAY)).filter((d) => d.open_cents > 0);
    expect(openInvoices(db).map((o) => [o.id, o.open_cents]).sort()).toEqual(open.map((d) => [d.id, d.open_cents]).sort());
    expect(open).toHaveLength(15);
  });

  it('derives the same money and status in SQL as invoiceDetail does in JS', () => {
    const c = customer('Rundung OG');
    // A draft, a float-rounded legacy invoice, a part-paid one, one with a credit note, a cancelled one.
    invoice(c, [{ q: 0.29, p: 50, r: 20 }, { q: 3, p: 333, r: 10 }]);
    const legacy = invoice(c, [{ q: 0.29, p: 50, r: 20 }, { q: 1.5, p: 999, r: 13 }], '2026-01-10');
    db.prepare("UPDATE invoices SET line_rounding = 'float' WHERE id = ?").run(legacy);
    const part = invoice(c, [{ q: 2.3333, p: 1999, r: 20 }, { q: 1, p: 501, r: 0 }], '2026-06-01');
    recordPayment(db, part, { date: '2026-06-02', amountCents: 1000, note: null });
    const credited = invoice(c, [{ q: 4, p: 2500, r: 20 }, { q: 1, p: 333, r: 10 }], '2026-06-03');
    issueCreditNote(db, credited, { issueDate: '2026-06-04', reason: 'Rabatt', lines: [{ description: 'R', quantity: 1, unitPriceCents: 1001, vatRate: 20 }] }, 'admin');
    recordPayment(db, credited, { date: '2026-06-05', amountCents: 10_000, note: null });
    const cancelled = invoice(c, [{ q: 1, p: 777, r: 20 }], '2026-06-06');
    cancelInvoice(db, cancelled, 'Doppelt', undefined, 'admin');

    for (const row of listInvoices(db, {}, TODAY)) {
      const { lines: _l, payments: _p, credit_notes: _c, creditable: _cr, vat_breakdown: _v, ...detail } = invoiceDetail(db, row.id, TODAY);
      expect(row, `invoice ${row.id}`).toEqual(Object.fromEntries(Object.keys(row).map((k) => [k, (detail as Record<string, unknown>)[k]])));
    }
  });
});

describe('GET /api/bills paging', () => {
  async function bills(n: number, values: (i: number) => Record<string, unknown> = () => ({})): Promise<BillRow[]> {
    const creditor = await request(app)
      .post('/api/creditors')
      .set('Cookie', cookie)
      .send({ name: 'Stadtwerke', iban: 'AT96 2011 1822 0212 0077', bic: 'GIBAATWWXXX' });
    const out: BillRow[] = [];
    for (let i = 0; i < n; i++) {
      const res = await request(app)
        .post('/api/bills')
        .set('Cookie', cookie)
        .send({ creditor_id: creditor.body.id, reference: `R-${i}`, amount_cents: 1000 + i, due_date: '2026-06-01', ...values(i) });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      out.push(res.body as BillRow);
    }
    return out;
  }

  it('returns 50 by default, slices stably and keeps the totals over every bill', async () => {
    await bills(55);
    const first = await get('/api/bills');
    expect(first.body.bills).toHaveLength(50);
    expect(first.body).toMatchObject({ total: 55, limit: 50, offset: 0 });
    expect(first.body.totals.open_count).toBe(55);
    const rest = await get('/api/bills?limit=50&offset=50');
    expect(rest.body.bills).toHaveLength(5);
    const ids = [...first.body.bills, ...rest.body.bills].map((b: BillRow) => b.id);
    expect(new Set(ids).size).toBe(55);
    // Same due date for all: the id tiebreaker keeps the order the same on every call.
    expect((await get('/api/bills?limit=50')).body.bills.map((b: BillRow) => b.id)).toEqual(first.body.bills.map((b: BillRow) => b.id));
  });

  it('filters on the derived status before the page', async () => {
    const made = await bills(6);
    for (const b of made.slice(0, 4)) {
      expect((await request(app).post(`/api/bills/${b.id}/mark-paid`).set('Cookie', cookie)).status).toBe(200);
    }
    const paid = await get('/api/bills?status=paid&limit=3');
    expect(paid.body.bills).toHaveLength(3);
    expect(paid.body.total).toBe(4);
    const open = await get('/api/bills?status=open');
    expect(open.body.total).toBe(2);
    expect((await get('/api/bills?limit=500')).status).toBe(422);
  });
});
