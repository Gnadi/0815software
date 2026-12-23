import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { DocumentReadingClient, ServiceError } from '../../clients/src/index.js';

const db = openDb(':memory:');
let server: Server;
let client: DocumentReadingClient;

beforeAll(async () => {
  const auth = { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('mod-04-invoice-billing', 'token', ['read'])] };
  server = createApp({ db, auth }).listen(0);
  await new Promise((r) => server.once('listening', r));
  client = new DocumentReadingClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceToken: 'token' });
});

afterAll(() => {
  server.close();
  db.close();
});

describe('DocumentReadingClient ↔ PS-15 contract', () => {
  it('reads an e-invoice into the fields a module books from', async () => {
    const xml = readFileSync(join(import.meta.dirname, 'fixtures', 'en16931', 'ubl-tc434-example1.xml'));
    const read = await client.readInvoice({ content_base64: xml.toString('base64'), filename: 'invoice.xml' });
    expect(read).toMatchObject({
      source: 'e-invoice',
      syntax: 'ubl',
      provider: 'none',
      model: null,
      fields: { invoice_number: '12115118', iban: 'NL57RABO0107307510', payable_cents: 25033, currency: 'EUR' },
      warnings: expect.any(Array),
    });
    expect(read.document_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.lines.length).toBeGreaterThan(0);
  });

  it('refuses in words the caller can show', async () => {
    const err = await client.readInvoice({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).status).toBe(422);
  });
});
