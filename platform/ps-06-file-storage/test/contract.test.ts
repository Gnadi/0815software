import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { FilesClient } from '../../clients/src/index.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};

let server: Server;
let baseUrl: string;
let db: Database.Database;

beforeAll(async () => {
  db = openDb(':memory:');
  server = createApp({ db, auth, signingSecret: 'sign-secret' }).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

describe('FilesClient ↔ PS-06 contract', () => {
  it('creates a bucket, stores, reads, stats, signs, and removes an object', async () => {
    const files = new FilesClient({ baseUrl, serviceToken: 'test-service' });

    const bucket = await files.createBucket('docs');
    expect(bucket.name).toBe('docs');

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const put = await files.put('docs', 'a.bin', bytes, { content_type: 'application/octet-stream' });
    expect(put.size).toBe(4);
    expect(put.sha256).toBeDefined();

    const got = await files.get('docs', 'a.bin');
    expect(Buffer.from(got.content_base64, 'base64')).toEqual(Buffer.from(bytes));

    const stat = await files.stat('docs', 'a.bin');
    expect(stat.key).toBe('a.bin');

    const signed = await files.signUrl('docs', 'a.bin', 60);
    expect(signed.url).toContain('/api/download?');
    expect(signed.url).toContain('bucket=docs');

    const removed = await files.remove('docs', 'a.bin');
    expect(removed.deleted).toBe(true);
  });

  it('puts an object under retention: replaced and removed by nobody, extended by the same bytes', async () => {
    const files = new FilesClient({ baseUrl, serviceToken: 'test-service' });
    await files.createBucket('archive');
    const year = new Date().getUTCFullYear();
    const put = await files.put('archive', 'INV-1.pdf', Buffer.from('one'), { retain_until: `${year + 7}-12-31` });
    expect(put.retain_until).toBe(`${year + 7}-12-31`);

    await expect(files.put('archive', 'INV-1.pdf', Buffer.from('two'))).rejects.toMatchObject({ status: 409 });
    await expect(files.remove('archive', 'INV-1.pdf')).rejects.toMatchObject({ status: 409 });

    const later = await files.put('archive', 'INV-1.pdf', Buffer.from('one'), { retain_until: `${year + 8}-12-31` });
    expect(later).toMatchObject({ sha256: put.sha256, retain_until: `${year + 8}-12-31` });
    expect((await files.stat('archive', 'INV-1.pdf')).retain_until).toBe(`${year + 8}-12-31`);
  });
});
