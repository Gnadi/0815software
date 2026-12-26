import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { noopPlatform, type InvoiceCancelledInfo, type PaymentRecordedInfo } from '../server/platform.js';
import { cancelInvoice, createDraft, finalizeInvoice, invoiceDetail, recordPayment } from '../server/invoices.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';

/**
 * Rule 4: every write names the person. A cancellation and a payment typed in
 * by hand used to store nobody and send no audit event.
 */

const auth: AuthConfig = { username: 'erika', password: 'pw', secret: 's'.repeat(32), ttlHours: 1, secureCookie: false };
const seller: SellerConfig = {
  name: 'Beispiel GmbH',
  addressLines: ['Hauptstraße 1', '80331 München', 'Deutschland'],
  vatId: 'DE123456789',
  iban: 'DE02 1203 0000 0000 2020 51',
  bic: 'BYLADEM1001',
};

function sentInvoice(db: Database.Database): number {
  const customerId = Number(
    db.prepare("INSERT INTO customers (name, address, created_at) VALUES ('Kunde AG', 'Weg 1', '2026-01-01T00:00:00Z')").run()
      .lastInsertRowid,
  );
  const id = createDraft(db, {
    customerId,
    paymentTermsDays: 14,
    note: null,
    lines: [{ description: 'Beratung', quantity: 1, unitPriceCents: 10000, vatRate: 19 }],
  });
  finalizeInvoice(db, id, '2026-10-20');
  return id;
}

describe('cancelling and recording a payment name the person', () => {
  it('stores who did it and tells the audit trail', async () => {
    const db = openDb(':memory:');
    const cancelled: InvoiceCancelledInfo[] = [];
    const paid: PaymentRecordedInfo[] = [];
    const app = createApp({
      db,
      auth,
      seller,
      platform: {
        ...noopPlatform,
        async invoiceCancelled(info) {
          cancelled.push(info);
        },
        async paymentRecorded(info) {
          paid.push(info);
        },
      },
    });
    const login = await request(app).post('/api/login').send({ username: 'erika', password: 'pw' });
    const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
    const paidId = sentInvoice(db);
    const cancelId = sentInvoice(db);

    const payment = await request(app)
      .post(`/api/invoices/${paidId}/payments`)
      .set('Cookie', cookie)
      .send({ date: '2026-10-25', amount_cents: 5000 });
    expect(payment.status).toBe(201);
    expect(payment.body.payments[0].actor).toBe('erika');
    expect(paid).toEqual([{ invoiceNumber: payment.body.number, date: '2026-10-25', totalFormatted: expect.any(String), actor: 'erika' }]);

    const cancel = await request(app).post(`/api/invoices/${cancelId}/cancel`).set('Cookie', cookie).send({ reason: 'doppelt' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.cancelled_by).toBe('erika');
    expect(cancelled).toEqual([{ number: cancel.body.number, reason: 'doppelt', actor: 'erika' }]);
  });

  it('leaves rows from before the columns without a name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mod04-actor-'));
    try {
      const file = join(dir, 'invoices.db');
      let db = openDb(file);
      const paidId = sentInvoice(db);
      const cancelId = sentInvoice(db);
      recordPayment(db, paidId, { date: '2026-10-25', amountCents: 5000, note: null, actor: 'erika' });
      cancelInvoice(db, cancelId, 'doppelt', '2026-10-24T10:00:00Z', 'erika');
      db.close();

      // The database as the previous release left it: neither column.
      const raw = new Database(file);
      for (const view of ['report_receivables_aging', 'report_payments', 'report_invoice_lines', 'report_invoices', 'report_credit_notes']) {
        raw.exec(`DROP VIEW IF EXISTS ${view}`);
      }
      raw.exec('ALTER TABLE invoices DROP COLUMN cancelled_by');
      raw.exec('ALTER TABLE payments DROP COLUMN actor');
      raw.close();

      db = openDb(file);
      expect(invoiceDetail(db, paidId).payments[0]!.actor).toBeNull();
      expect(invoiceDetail(db, cancelId).cancelled_by).toBeNull();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a number is used or not drawn at all', () => {
  it('leaves the draft without one when freezing the invoice fails, and the next gets it', () => {
    const db = openDb(':memory:');
    const draft = (n: number) => {
      const customerId = Number(db.prepare("INSERT INTO customers (name, address, created_at) VALUES (?, 'Weg 1', '2026-01-01T00:00:00Z')").run(`Kunde ${n}`).lastInsertRowid);
      return createDraft(db, { customerId, paymentTermsDays: 14, note: null, lines: [{ description: 'Beratung', quantity: 1, unitPriceCents: 10000, vatRate: 19 }] });
    };
    const [broken, next] = [draft(1), draft(2)];
    expect(() =>
      finalizeInvoice(db, broken, '2026-10-20', undefined, () => {
        throw new Error('freezing failed');
      }),
    ).toThrow('freezing failed');
    expect(db.prepare('SELECT status, number, issue_date FROM invoices WHERE id = ?').get(broken)).toEqual({ status: 'draft', number: null, issue_date: null });
    expect(finalizeInvoice(db, next, '2026-10-20').number).toBe('INV-2026-0001');
    expect(finalizeInvoice(db, broken, '2026-10-20').number).toBe('INV-2026-0002');
  });
});
