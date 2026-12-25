import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import type { ModelChatInput } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { speakAtHome } from '../server/language.js';
import { createRunner, type Runner, type ToolHost } from '../server/runs.js';
import type { Connectors } from '../server/connectors.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * A check agent (server/checks.ts, docs/AI-AGENTS-BROWSER.md § 4a): every
 * planned step gets a recorded verdict with a screenshot, and the protocol in
 * the report is derived from those records — a skipped step shows as such.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const PLAN = { preview_url: 'http://vorschau.firma.internal:3000/', steps: ['Als Testkunde anmelden', 'Angebot anlegen', 'PDF öffnen — Summe muss 1.234,00 € sein'] };

let db: Database.Database;
let app: Express;
let runner: Runner;
let seen: ModelChatInput[];
let called: { name: string; args: Record<string, unknown> }[];
let shotFails = false;

const host: ToolHost = {
  async tools(_run, names) {
    return names.map((name) => ({ name, description: name, input_schema: { type: 'object' } }));
  },
  async call(_run, name, args) {
    called.push({ name, args });
    if (name === 'browser.screenshot') {
      if (shotFails) throw new Error('no browser');
      return { output: `Screenshot “${String(args.caption)}.jpg” of http://vorschau.firma.internal:3000/: it is attached to the report.` };
    }
    return { output: 'Page: http://vorschau.firma.internal:3000/' };
  },
};
const connectors: Connectors = {
  ...host,
  async catalogue() {
    return {
      actions: ['browser.open', 'browser.screenshot'].map((name) => ({ name, module: 'connector:4', module_label: 'Browser', title: name, description: name })),
      problems: [],
    };
  },
  links: [],
  refresh() {},
  async forget() {},
};
// Records step 1 passed and step 2 failed, then finishes — step 3 left out.
const gateway: ModelGateway = {
  real: true,
  async models() {
    return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
  },
  async chat(input) {
    seen.push(input);
    const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
    const turns = input.messages.filter((m) => m.role === 'assistant').length;
    if (turns === 0) return { ...base, text: '', tool_calls: [{ id: 'c1', name: 'browser__open', arguments: { url: PLAN.preview_url } }], stop_reason: 'tool_calls' };
    if (turns === 1) {
      return {
        ...base,
        text: '',
        tool_calls: [
          { id: 'c2', name: 'check__record', arguments: { step: 1, result: 'passed', note: 'Angemeldet als Testkunde', screenshot: true } },
          { id: 'c3', name: 'check__record', arguments: { step: 2, result: 'failed', note: 'Knopf | Angebot fehlt', screenshot: true } },
          { id: 'c4', name: 'check__record', arguments: { step: 9, result: 'passed', note: 'gibt es nicht' } },
        ],
        stop_reason: 'tool_calls',
      };
    }
    return { ...base, text: 'Alles bestens.', tool_calls: [], stop_reason: 'end' };
  },
};
const as = (who = 'eva@acme.test') => `${COOKIE_NAME}=${openSessions(db, auth).create(who, 'edit')}`;
const definition = (over: Record<string, unknown> = {}) => ({
  title: 'Angebote prüfen',
  goal: 'Prüfe die neue Fassung der Angebote.',
  instructions: '',
  model_id: 7,
  tools: ['browser.open', 'browser.screenshot'],
  run_budget_cents: null,
  default_schedule: { kind: 'manual' },
  check: PLAN,
  ...over,
});

beforeEach(() => {
  db = openDb(':memory:');
  seen = [];
  called = [];
  shotFails = false;
  runner = createRunner({ db, gateway, tools: host, maxParallel: 1 });
  app = createApp({ db, auth, gateway, runner, connectors, tools: host });
});

afterEach(() => speakAtHome('en'));

async function checkRun(): Promise<{ run: number; report: { title: string; content: string; files?: unknown[] } }> {
  const created = await request(app).post('/api/agents').set('Cookie', as()).send(definition()).expect(201);
  const run = (await request(app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', as()).send({}).expect(202)).body.run.id as number;
  await runner.drain();
  const detail = (await request(app).get(`/api/runs/${run}`).set('Cookie', as()).expect(200)).body.run;
  expect(detail.status).toBe('succeeded');
  const report = (await request(app).get(`/api/reports/${detail.report_id}`).set('Cookie', as()).expect(200)).body.report;
  return { run, report };
}

describe('a check agent', () => {
  it('is defined with a preview, steps, and a browser that takes screenshots', async () => {
    const fields = async (over: Record<string, unknown>) => ((await request(app).post('/api/agents').set('Cookie', as()).send(definition(over)).expect(422)).body.details as { field: string }[]).map((d) => d.field);
    expect(await fields({ check: { preview_url: 'vorschau', steps: ['a'] } })).toContain('check.preview_url');
    expect(await fields({ check: { preview_url: PLAN.preview_url, steps: [] } })).toContain('check.steps');
    expect(await fields({ tools: ['browser.open'] })).toContain('check');
    const ok = await request(app).post('/api/agents').set('Cookie', as()).send(definition()).expect(201);
    expect(ok.body.agent.check).toEqual(PLAN);
  });

  it('is told the preview and the steps, and records each verdict with a screenshot', async () => {
    const { run } = await checkRun();
    const first = seen[0]!;
    expect(first.messages[0]!.content).toMatch(/You check an implementation at http:\/\/vorschau\.firma\.internal:3000\//);
    expect(first.messages[1]!.content).toMatch(/1\. Als Testkunde anmelden\n2\. Angebot anlegen\n3\. PDF öffnen/);
    expect(first.tools?.map((t) => t.name)).toContain('check__record');
    expect(called.filter((c) => c.name === 'browser.screenshot').map((c) => c.args)).toEqual([{ caption: 'Step 1' }, { caption: 'Step 2' }]);
    const rows = db.prepare('SELECT step, result, screenshot FROM run_checks WHERE run_id = ? ORDER BY id').all(run);
    expect(rows).toEqual([
      { step: 1, result: 'passed', screenshot: 'Step 1.jpg' },
      { step: 2, result: 'failed', screenshot: 'Step 2.jpg' },
    ]);
    // A step that is not planned is refused, not recorded.
    const toolSteps = (await request(app).get(`/api/runs/${run}`).set('Cookie', as())).body.run.steps.filter((s: { name: string }) => s.name === 'check.record');
    expect(toolSteps.at(-1).output).toMatch(/step must be from 1 to 3/);
    expect(() => db.prepare('UPDATE run_checks SET result = ? WHERE run_id = ?').run('passed', run)).toThrow(/append-only/);
  });

  it('reports a protocol derived from the records — a skipped step stays visible, whatever the model says', async () => {
    const { report } = await checkRun();
    expect(report.title).toMatch(/^Check protocol · Angebote prüfen · /);
    expect(report.content).toContain('Alles bestens.');
    expect(report.content).toContain('Result: 1 passed · 1 failed · 0 not checkable · 1 not checked');
    expect(report.content).toContain('| 1 | Als Testkunde anmelden | passed | Angemeldet als Testkunde | Step 1.jpg |');
    expect(report.content).toContain('| 2 | Angebot anlegen | FAILED | Knopf \\| Angebot fehlt | Step 2.jpg |');
    expect(report.content).toContain('| 3 | PDF öffnen — Summe muss 1.234,00 € sein | not checked | — | — |');
  });

  it('keeps the verdict when the screenshot cannot be taken', async () => {
    shotFails = true;
    const { report } = await checkRun();
    expect(report.content).toContain('| 1 | Als Testkunde anmelden | passed | Angemeldet als Testkunde | — |');
  });

  it('writes the protocol in the language of the company, while the verdicts stay codes', async () => {
    await speakAtHome('de');
    const { run, report } = await checkRun();
    expect(report.title).toMatch(/^Prüfprotokoll · Angebote prüfen · \d{4}-/);
    expect(report.content).toContain('## Prüfprotokoll');
    expect(report.content).toContain('Ergebnis: 1 bestanden · 1 nicht bestanden · 0 nicht prüfbar · 1 nicht geprüft');
    expect(report.content).toContain('| # | Schritt | Ergebnis | Beobachtung | Bildschirmfoto |');
    expect(report.content).toContain('| 2 | Angebot anlegen | NICHT BESTANDEN | Knopf \\| Angebot fehlt | Schritt 2.jpg |');
    // The person's words and the model's answer are nobody's to translate.
    expect(report.content).toContain('Alles bestens.');
    expect(db.prepare('SELECT result FROM run_checks WHERE run_id = ? ORDER BY id').all(run)).toEqual([{ result: 'passed' }, { result: 'failed' }]);
  });
});
