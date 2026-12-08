import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import type { GatewayAction } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createExternal, type GatewayApi } from '../server/external.js';
import { executionFile, executionFiles } from '../server/execution-files.js';

/**
 * Uploads from 0815 (server/execution-files.ts, docs/AI-AGENTS-BROWSER.md
 * § 6): the person gives their agent files; the agent sees their names, the
 * bytes go to the browser without passing the model, and PS-13 asks the
 * person before each upload.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const PDF = Buffer.from('%PDF-1.4\nRechnung 7\n%%EOF\n');

let db: Database.Database;
let app: Express;
const as = (who = 'eva@acme.test') => `${COOKIE_NAME}=${openSessions(db, auth).create(who, 'edit')}`;

async function execution(who = 'eva@acme.test'): Promise<number> {
  const created = await request(app)
    .post('/api/agents')
    .set('Cookie', as(who))
    .send({ title: 'Belege', goal: 'Lade die Rechnung im Portal hoch.', instructions: '', model_id: 0, tools: [], run_budget_cents: null, default_schedule: { kind: 'manual' } })
    .expect(201);
  return created.body.execution.id as number;
}
const add = (id: number, name: string, bytes: Buffer, who = 'eva@acme.test') => request(app).post(`/api/executions/${id}/files`).set('Cookie', as(who)).send({ name, content: bytes.toString('base64') });

beforeEach(() => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
});

describe('a person’s files for their agent', () => {
  it('are theirs to add, see and remove — nobody else’s', async () => {
    const id = await execution();
    const added = await add(id, '../Rechnung 7.pdf', PDF);
    expect(added.status).toBe(201);
    expect(added.body.files).toEqual([expect.objectContaining({ name: 'Rechnung 7.pdf', type: 'application/pdf', size: PDF.length })]);
    expect(added.body.files[0]).not.toHaveProperty('content');

    expect((await add(id, 'x.pdf', PDF, 'max@acme.test')).status).toBe(404);
    expect((await request(app).get(`/api/executions/${id}/files`).set('Cookie', as('max@acme.test'))).status).toBe(404);
    expect((await request(app).delete(`/api/executions/${id}/files/${added.body.files[0].id}`).set('Cookie', as('max@acme.test'))).status).toBe(404);

    expect((await request(app).get(`/api/executions/${id}/files`).set('Cookie', as())).body.files).toHaveLength(1);
    await request(app).delete(`/api/executions/${id}/files/${added.body.files[0].id}`).set('Cookie', as()).expect(200);
    expect(executionFiles(db, id)).toEqual([]);
  });

  it('take larger bodies than the rest, but only once signed in', async () => {
    const id = await execution();
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024, 0x20)]);
    expect((await add(id, 'gross.pdf', big)).status).toBe(201);
    expect((await request(app).post(`/api/executions/${id}/files`).send({ name: 'gross.pdf', content: big.toString('base64') })).status).toBe(401);
  });

  it('are only harmless kinds, and at most five', async () => {
    const id = await execution();
    const refused = async (name: string, bytes: Buffer) => (await add(id, name, bytes)).body.details?.[0]?.message;
    expect(await refused('setup.pdf', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(32)]))).toMatch(/not what its name says/);
    expect(await refused('notiz.txt', Buffer.from('<script>alert(1)</script>'))).toMatch(/not what its name says/);
    expect(await refused('tool.exe', Buffer.from('MZ'))).toMatch(/only PDF/);
    expect(await refused('bild.svg', Buffer.from('<svg/>'))).toMatch(/only PDF/);
    for (let i = 0; i < 5; i += 1) await add(id, `r${i}.pdf`, PDF).expect(201);
    expect(await refused('r5.pdf', PDF)).toMatch(/at most 5/);
  });
});

describe('uploading in the browser', () => {
  const UPLOAD = {
    connector_id: 4, connector: 'Browser', kind: 'browser', template: null, version: 1, action: 'browser.upload', name: 'upload',
    title: 'Datei hochladen', description: 'Put one of the files you were given into a file field.', input_schema: { type: 'object' }, access: 'read', personal_data: true, auth_mode: 'none', ready: true,
  } as unknown as GatewayAction;

  it('names the files to the model and sends their bytes to the browser, not to the model', async () => {
    const mine = await execution();
    const other = await execution('max@acme.test');
    await add(mine, 'Rechnung 7.pdf', PDF).expect(201);
    const foreign = (await add(other, 'Fremd.pdf', PDF, 'max@acme.test').expect(201)).body.files[0].id as number;
    const docId = executionFiles(db, mine)[0]!.id;

    const given: { name: string; content: string; run_id: string }[] = [];
    const calls: Record<string, unknown>[] = [];
    const api = {
      async gatewayCatalogue() {
        return { actions: [UPLOAD] };
      },
      async giveBrowserFile(input: { name: string; content: string; run_id: string }) {
        given.push(input);
        return { file: { file: 'f1', name: input.name, type: 'application/pdf', size: PDF.length } };
      },
      async callAction(input: { arguments: Record<string, unknown> }) {
        calls.push(input.arguments);
        return { result: { status: 'done', text: 'Uploaded “Rechnung 7.pdf” after the person said yes.' }, text: '', bytes: 0, version: 1, cost_microcents: 0 };
      },
    } as unknown as GatewayApi;
    const host = createExternal(api, { uploadable: (run) => executionFiles(db, run.executionId), uploadFile: (run, id) => executionFile(db, run.executionId, id) });
    const RUN = { person: 'eva@acme.test', executionId: mine, runId: 9, companyData: false, agentId: 1 };

    const [tool] = await host.tools(RUN, ['browser.upload']);
    expect(tool!.description).toContain(`doc-${docId} “Rechnung 7.pdf”`);
    expect(tool!.description).not.toContain('Fremd');

    const out = await host.call(RUN, 'browser.upload', { ref: 'e3', file: `doc-${docId}` });
    expect(out.output).toMatch(/Uploaded/);
    expect(given).toEqual([expect.objectContaining({ name: 'Rechnung 7.pdf', content: PDF.toString('base64'), run_id: 'mod-18:run-9' })]);
    // The action gets the browser's handle — the model's arguments never carried the file.
    expect(calls).toEqual([{ ref: 'e3', file: 'f1' }]);

    // Another person's file, or one that does not exist: nothing leaves.
    expect((await host.call(RUN, 'browser.upload', { ref: 'e3', file: `doc-${foreign}` })).output).toMatch(/No such file/);
    expect((await host.call(RUN, 'browser.upload', { ref: 'e3', file: '/etc/passwd' })).output).toMatch(/No such file/);
    expect(given).toHaveLength(1);
  });

  it('tells the model when it has nothing to upload', async () => {
    const mine = await execution();
    const api = {
      async gatewayCatalogue() {
        return { actions: [UPLOAD] };
      },
    } as unknown as GatewayApi;
    const host = createExternal(api, { uploadable: (run) => executionFiles(db, run.executionId) });
    const [tool] = await host.tools({ person: 'eva@acme.test', executionId: mine, runId: 1, companyData: false }, ['browser.upload']);
    expect(tool!.description).toMatch(/given no files/);
  });
});
