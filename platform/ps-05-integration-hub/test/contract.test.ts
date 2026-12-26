import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { loadKey } from '../server/crypto.js';
import type { AuthConfig } from '../server/auth.js';
import { defaultMailTransport } from '../server/imap.js';
import { rawMessage, startFakeImap } from './fixtures/fake-imap.js';
import { TEST_CERT } from './fixtures/tls.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { IntegrationClient } from '../../clients/src/index.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};
const encKey = loadKey('11'.repeat(32));

let server: Server;
let baseUrl: string;
let db: Database.Database;

beforeAll(async () => {
  db = openDb(':memory:');
  seed(db, encKey);
  server = createApp({ db, auth, encryptionKey: encKey, webhookSecret: 'whsec-test', mailTransport: defaultMailTransport({ ca: TEST_CERT }) }).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

async function adminToken(): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-pass' }),
  });
  return ((await res.json()) as { token: string }).token;
}

describe('IntegrationClient ↔ PS-05 contract', () => {
  it('lists connections and enqueues a sync job (both admin-gated)', async () => {
    const client = new IntegrationClient({ baseUrl, identityToken: await adminToken() });

    const listed = await client.listConnections();
    expect(listed.connections.length).toBeGreaterThanOrEqual(1);

    // sync() must read the { sync_job } envelope, not a flat { id, status }.
    const job = await client.sync(1, 'pull');
    expect(job.sync_job.connection_id).toBe(1);
    expect(job.sync_job.status).toBeDefined();
  });

  it('reads a mailbox as a machine: probe, fetch, acknowledge', async () => {
    const imap = await startFakeImap({
      mode: 'tls',
      username: 'u@x.example',
      password: 'pw',
      messages: [{ uid: 7, raw: rawMessage({ From: 'Anna <anna@kunde.example>', Subject: 'Hallo', 'Message-ID': '<c1@x>' }, 'Text') }],
    });
    try {
      const created = await fetch(`${baseUrl}/api/connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await adminToken()}` },
        body: JSON.stringify({ provider: 'imap', name: 'Inbox', credentials: { host: 'localhost', port: imap.port, username: 'u@x.example', password: 'pw' } }),
      });
      const { connection } = (await created.json()) as { connection: { id: number } };
      // The module's own credential — not an admin session.
      const client = new IntegrationClient({ baseUrl, serviceToken: 'test-service' });
      expect((await client.listMailboxes()).connections).toEqual([expect.objectContaining({ id: connection.id, provider: 'imap', external_account: 'u@x.example @ localhost' })]);
      expect(await client.probeMailbox(connection.id)).toMatchObject({ mailbox: 'INBOX', unseen: 1 });
      const mail = await client.fetchMail(connection.id, { limit: 5 });
      expect(mail.messages[0]).toMatchObject({ uid: 7, message_id: 'c1@x', subject: 'Hallo', text: 'Text', from: { address: 'anna@kunde.example' } });
      expect(await client.ackMail(connection.id, mail.uidvalidity, [7])).toEqual({ acknowledged: 1 });
      expect(imap.messages[0]!.seen).toBe(true);
    } finally {
      await imap.close();
    }
  });

  it('drives the connector gateway as a machine: request, set up, read the Graph pack, approve, catalogue', async () => {
    const client = new IntegrationClient({ baseUrl, serviceToken: 'test-service' });
    const { connector } = await client.requestConnector({ name: 'Microsoft 365', kind: 'm365_graph', reason: 'Mails', actor: 'ada@firma.example' });
    expect(connector).toMatchObject({ status: 'requested', prefix: 'm365', requested_by: 'ada@firma.example' });
    const set = await client.configureConnector(connector.id, { tenant: 'contoso.onmicrosoft.com', client_id: 'app-1', secret: 's3cret', actor: 'admin@firma.example' });
    expect(set.connector).toMatchObject({ status: 'draft', has_secret: true, settings: { auth_mode: 'person' } });
    const { offered } = await client.discoverConnector(connector.id, { actor: 'admin@firma.example' });
    expect(offered!.find((a) => a.name === 'mail_search')).toMatchObject({ access: 'read' });
    const approved = await client.approveConnector(connector.id, { actions: [{ name: 'mail_search' }], actor: 'admin@firma.example' });
    expect(approved.connector.version).toMatchObject({ version: 1, approved_by: 'admin@firma.example' });
    const { actions } = await client.gatewayCatalogue('ben@firma.example');
    expect(actions).toEqual([expect.objectContaining({ action: 'm365.mail_search', ready: false, reason: 'Your own account is not connected yet.' })]);
    expect((await client.getConnector(connector.id)).events.map((e) => e.type)).toEqual(['requested', 'configured', 'discovered', 'approved']);
    expect((await client.listConnectors()).connectors).toHaveLength(1);
    expect(await client.listGatewayCalls({ connector_id: connector.id })).toMatchObject({ calls: [], total: 0 });
    await expect(client.callAction({ connector_id: connector.id, action: 'mail_search', arguments: { query: 'x' }, person: 'ben@firma.example' })).rejects.toMatchObject({ status: 409 });
    expect((await client.withdrawConnector(connector.id, { reason: 'Test', actor: 'admin@firma.example' })).connector.status).toBe('withdrawn');
  });
});
