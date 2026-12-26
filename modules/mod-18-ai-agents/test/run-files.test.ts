import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { BrowserFile, GatewayAction } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createRunner, purgeOldRuns, type Runner, type ToolHost } from '../server/runs.js';
import { createExternal, type GatewayApi } from '../server/external.js';
import { keepRunFiles } from '../server/run-files.js';
import type { Connectors } from '../server/connectors.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * Downloads as the report's attachments (server/run-files.ts,
 * docs/AI-AGENTS-BROWSER.md § 6): taken from the browser before it closes,
 * checked once more by their bytes, served only as downloads, to whoever may
 * see the run or its report — and gone with the report.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

const PDF = Buffer.from('%PDF-1.4\nPreisliste\n%%EOF\n');
const file = (name: string, type: string, bytes: Buffer): BrowserFile => ({ name, type, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes.toString('base64') });

describe('the browser host at the end of a run', () => {
  const ACTION = {
    connector_id: 4, connector: 'Browser', kind: 'browser', template: null, version: 1, action: 'browser.open', name: 'open',
    title: 'Öffnen', description: 'Open a page', input_schema: { type: 'object' }, access: 'read', personal_data: true, auth_mode: 'none', ready: true,
  } as unknown as GatewayAction;
  const RUN = { person: 'eva@acme.test', executionId: 1, runId: 9, companyData: false, agentId: 3 };

  it('takes the downloads before it closes the browser, and a failure loses only the files', async () => {
    const calls: string[] = [];
    const kept: BrowserFile[][] = [];
    let fail = false;
    const api = {
      async gatewayCatalogue() {
        return { actions: [ACTION] };
      },
      async callAction() {
        return { result: { status: 'done', text: 'Page' }, text: '', bytes: 0, version: 1, cost_microcents: 0 };
      },
      async takeBrowserFiles(input: { run_id: string; person: string }) {
        calls.push(`take ${input.run_id} ${input.person}`);
        if (fail) throw new Error('PS-05 is down');
        return { files: [file('list.pdf', 'application/pdf', PDF)] };
      },
      async browserClose() {
        calls.push('close');
        return { ok: true };
      },
    } as unknown as GatewayApi;
    const host = createExternal(api, { keepFiles: (_run, files) => kept.push(files) });
    await host.tools(RUN, ['browser.open']);
    await host.call(RUN, 'browser.open', { url: 'https://portal.example.at/' });
    await host.finish(RUN);
    expect(calls).toEqual(['take mod-18:run-9 eva@acme.test', 'close']);
    expect(kept[0]![0]!.name).toBe('list.pdf');

    fail = true;
    calls.length = 0;
    await host.tools(RUN, ['browser.open']);
    await host.call(RUN, 'browser.open', { url: 'https://portal.example.at/' });
    await host.finish(RUN);
    // The browser closes all the same.
    expect(calls.at(-1)).toBe('close');
  });
});

describe('a run’s attachments', () => {
  let db: Database.Database;
  let app: Express;
  let runner: Runner;
  let incoming: BrowserFile[];

  const host: ToolHost = {
    async tools() {
      return [{ name: 'browser.open', description: 'Open a page', input_schema: { type: 'object' } }];
    },
    async call() {
      return { output: 'Downloaded “list.pdf”: it is attached to the report.' };
    },
    async finish(run) {
      keepRunFiles(db, run.runId, incoming, new Date().toISOString());
    },
  };
  const connectors: Connectors = {
    ...host,
    async catalogue() {
      return { actions: [{ name: 'browser.open', module: 'connector:4', module_label: 'Browser', title: 'Öffnen', description: 'Open a page' }], problems: [] };
    },
    links: [],
    refresh() {},
    async forget() {},
  };
  const gateway: ModelGateway = {
    real: true,
    async models() {
      return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
    },
    async chat(input) {
      const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
      if (!input.messages.some((m) => m.role === 'tool')) return { ...base, text: '', tool_calls: [{ id: 'c1', name: 'browser__open', arguments: { url: 'https://portal.example.at/' } }], stop_reason: 'tool_calls' };
      return { ...base, text: 'Preisliste liegt bei.', tool_calls: [], stop_reason: 'end' };
    },
  };
  const as = (who = 'eva@acme.test', level: 'view' | 'edit' | 'manage' = 'edit') => `${COOKIE_NAME}=${openSessions(db, auth).create(who, level)}`;

  beforeEach(() => {
    db = openDb(':memory:');
    incoming = [file('list.pdf', 'application/pdf', PDF)];
    runner = createRunner({ db, gateway, tools: host, maxParallel: 1 });
    app = createApp({ db, auth, gateway, runner, connectors, tools: host });
  });

  async function finishedRun(): Promise<{ run: number; report: number }> {
    const created = await request(app)
      .post('/api/agents')
      .set('Cookie', as())
      .send({ title: 'Preise', goal: 'Hol die Preisliste.', instructions: '', model_id: 7, tools: ['browser.open'], run_budget_cents: null, default_schedule: { kind: 'manual' } })
      .expect(201);
    const run = (await request(app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', as()).send({}).expect(202)).body.run.id as number;
    await runner.drain();
    const detail = (await request(app).get(`/api/runs/${run}`).set('Cookie', as()).expect(200)).body.run;
    return { run, report: detail.report_id };
  }

  it('are listed on the run and the report and come only as a download', async () => {
    const { run, report } = await finishedRun();
    const onRun = (await request(app).get(`/api/runs/${run}`).set('Cookie', as())).body.run.files;
    expect(onRun).toEqual([expect.objectContaining({ name: 'list.pdf', type: 'application/pdf', size: PDF.length })]);
    expect(onRun[0]).not.toHaveProperty('content');
    const onReport = (await request(app).get(`/api/reports/${report}`).set('Cookie', as())).body.report.files;
    expect(onReport).toEqual(onRun);

    const got = await request(app).get(`/api/reports/${report}/files/${onRun[0].id}`).set('Cookie', as()).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(got.status).toBe(200);
    expect(Buffer.compare(got.body as Buffer, PDF)).toBe(0);
    expect(got.headers['content-disposition']).toMatch(/^attachment; filename="list\.pdf"/);
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.headers['content-security-policy']).toMatch(/sandbox/);
    expect(got.headers['cache-control']).toBe('private, no-store');
    await request(app).get(`/api/runs/${run}/files/${onRun[0].id}`).set('Cookie', as()).expect(200);
  });

  it('follow the report: hidden from others until shared, gone when it is deleted', async () => {
    const { run, report } = await finishedRun();
    const id = (await request(app).get(`/api/runs/${run}`).set('Cookie', as())).body.run.files[0].id;
    // Another person: neither through the run nor through the report.
    expect((await request(app).get(`/api/runs/${run}/files/${id}`).set('Cookie', as('max@acme.test'))).status).toBe(404);
    expect((await request(app).get(`/api/reports/${report}/files/${id}`).set('Cookie', as('max@acme.test'))).status).toBe(404);
    // Not a file of this report under another report's address.
    expect((await request(app).get(`/api/reports/${report}/files/${id + 1}`).set('Cookie', as())).status).toBe(404);

    await request(app).post(`/api/reports/${report}/share`).set('Cookie', as()).send({ visibility: 'all' }).expect(200);
    expect((await request(app).get(`/api/reports/${report}/files/${id}`).set('Cookie', as('max@acme.test'))).status).toBe(200);
    // The run stays its person's.
    expect((await request(app).get(`/api/runs/${run}/files/${id}`).set('Cookie', as('max@acme.test'))).status).toBe(404);

    await request(app).delete(`/api/reports/${report}`).set('Cookie', as()).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_files').get()).toEqual({ n: 0 });
  });

  it('go with the run’s retention unless the report is kept', async () => {
    const first = await finishedRun();
    const second = await finishedRun();
    await request(app).post(`/api/reports/${second.report}/keep`).set('Cookie', as()).send({ kept: true }).expect(200);
    purgeOldRuns(db, 30, Date.now() + 31 * 86_400_000);
    const left = db.prepare('SELECT run_id FROM run_files').all() as { run_id: number }[];
    expect(left.map((r) => r.run_id)).toEqual([second.run]);
    expect(left.map((r) => r.run_id)).not.toContain(first.run);
  });

  it('keeps nothing that is not what it says it is', async () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const macro = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml word/vbaProject.bin')]);
    incoming = [
      file('rechnung.pdf', 'application/pdf', html),
      file('notes.txt', 'text/plain', html),
      file('brief.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', macro),
      { ...file('list.pdf', 'application/pdf', PDF), sha256: '0'.repeat(64) },
      file('ok.csv', 'text/csv', Buffer.from('a;b\n1;2\n')),
    ];
    const { run } = await finishedRun();
    const files = (await request(app).get(`/api/runs/${run}`).set('Cookie', as())).body.run.files as { name: string; type: string }[];
    expect(files.map((f) => f.name)).toEqual(['ok.csv']);
    const csv = await request(app).get(`/api/runs/${run}/files/${(files[0] as unknown as { id: number }).id}`).set('Cookie', as());
    // Text is never served as something a browser would render.
    expect(csv.headers['content-type']).toBe('application/octet-stream');
  });
});
