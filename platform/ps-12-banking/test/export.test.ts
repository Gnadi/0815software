import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { serviceCaller } from '../server/callers.js';
import { openDb } from '../server/db.js';
import { Transport } from '../server/transport.js';
/** Subject access (GDPR Art. 15): the operator's token gets the answer, a module's does not. */
const db = openDb(':memory:');
const app = createApp({
  db,
  auth: {
    username: 'admin',
    password: 'p',
    secret: 's',
    ttlHours: 1,
    secureCookie: false,
    callers: [serviceCaller('operator', 'operator-token', ['export']), serviceCaller('mod-04-invoice-billing', 'module-token', ['orders'])],
  },
  keySecret: '55'.repeat(32),
  transport: new Transport({ post: async () => ({ status: 200, body: '' }) }),
  exchangeRetentionDays: 730,
});
const ask = (subject: string, token = 'operator-token') => request(app).get('/api/export').query({ subject }).set('X-Service-Token', token);

db.exec(`
  PRAGMA foreign_keys = OFF;
  INSERT INTO statements (id, connection_id, download_id, public_id, account_iban, version, message_id, statement_id, entry_count, stored_at) VALUES (1, 1, 1, 'stm_1', 'AT611904300234573201', '08', 'M1', 'S1', 2, '2026-12-01T00:00:00Z');
  INSERT INTO statement_entries (statement_id, seq, amount, currency, credit, status, counterparty_name, counterparty_iban, remittance) VALUES
    (1, 1, '10.00', 'EUR', 1, 'BOOK', 'Ada Lovelace', 'DE89370400440532013000', 'Rechnung 1'), (1, 2, '20.00', 'EUR', 1, 'BOOK', 'Bob', 'DE02120300000000202051', 'Rechnung 2');
`);

describe('subject export', () => {
  it('finds bank entries by IBAN however it is written, and by name', async () => {
    for (const who of ['DE89 3704 0044 0532 0130 00', 'de89370400440532013000', 'ada lovelace']) {
      const { body } = await ask(who);
      expect(body.records.statement_entries, who).toMatchObject([{ counterparty_name: 'Ada Lovelace', amount: '10.00', account_iban: 'AT611904300234573201' }]);
    }
  });

  it('ages out bank conversations on the tick a stack drives, not only on the internal one', async () => {
    db.exec("INSERT INTO bank_exchanges (phase, url, request, started_at, finished_at, duration_ms) VALUES ('hpb', 'https://bank.example', '<x/>', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', 1)");
    const { body: login } = await request(app).post('/api/login').send({ username: 'admin', password: 'p' });
    const res = await request(app).post('/api/tick').set('Authorization', `Bearer ${login.token}`);
    expect(res.body.exchanges_pruned).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM bank_exchanges').get()).toEqual({ n: 0 });
  });

  it('answers the operator only, and only for a named subject', async () => {
    expect((await ask('ada@acme.test', 'module-token')).status).toBe(403);
    expect((await ask('ada@acme.test', 'nobody')).status).toBe(401);
    expect((await request(app).get('/api/export?subject=x')).status).toBe(401);
    expect((await ask(' ')).status).toBe(422);
    expect((await ask('%')).body.records).toEqual({});
    expect((await ask('nobody@acme.test')).body.records).toEqual({});
  });
});
