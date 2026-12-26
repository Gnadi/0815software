import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { blobPath, writeBlob } from '../server/storage.js';
import { testModule } from './helpers/app.js';

/** A stored file is what its name — the SHA-256 of what was uploaded — says. */
describe('the blob store', () => {
  it('replaces a cut-off file with the good one, and "re-index" names what is damaged', async () => {
    const m = await testModule();
    const [admin, theo] = await Promise.all([m.login('admin'), m.login('theo')]);
    const matter = await m.matter(theo, 'MAT-2026-021');
    const bytes = Buffer.from('Der ganze Vertrag, siebenunddreissig Bytes');
    const doc = (await m.upload(theo, matter.id, bytes, 'Vertrag', 'v.txt', 'text/plain')).body.document.id as number;
    const path = blobPath(m.storageDir, writeBlob(m.storageDir, bytes).storagePath);

    writeFileSync(path, bytes.subarray(0, 7)); // what a full disk used to leave
    const check = async () => (await request(m.app).post('/api/admin/reindex').set('Cookie', admin).expect(200)).body.damaged;
    expect(await check()).toEqual([`document ${doc} v1`]);

    await m.upload(theo, matter.id, bytes, 'Vertrag, nochmals', 'v.txt', 'text/plain');
    expect(readFileSync(path)).toEqual(bytes);
    expect(await check()).toEqual([]);
    expect(readdirSync(m.storageDir).filter((f) => f.endsWith('.part'))).toEqual([]);
  });
});
