import type Database from 'better-sqlite3';
import { t } from './language.js';
import type { CheckPlan, CheckResult, FieldError } from '../shared/types.js';

/**
 * Checking an implementation (docs/AI-AGENTS-BROWSER.md § 4a): a check agent
 * goes through steps written in everyday language on one preview address
 * and gives each one *passed / failed / not checkable*, with a screenshot as
 * evidence.
 *
 * The verdicts are rows, not prose: the model records each one with the
 * built-in action `check.record`, and the protocol in the report is derived
 * from those rows — every planned step appears, one never recorded as "not
 * checked", so a model that skips a step cannot make it look passed. The
 * protocol is part of the report's content, so the report series shows what
 * changed from one version of the implementation to the next. It is written
 * in the company's language (server/language.ts), like every document; the
 * rows hold codes, so the language never reaches a verdict.
 */

export const CHECK_RESULTS = ['passed', 'failed', 'not_checkable'] as const;

export const MAX_CHECK_STEPS = 30;

/** The check part of an agent's definition, checked; null when there is none. */
export function validateCheck(raw: unknown, errors: FieldError[]): CheckPlan | null {
  if (raw === undefined || raw === null) return null;
  const o = raw as Record<string, unknown>;
  let preview = '';
  try {
    const u = new URL(String(o.preview_url ?? '').trim());
    if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) preview = u.href;
  } catch {
    // reported below
  }
  if (!preview) errors.push({ field: 'check.preview_url', message: 'must be the preview address, like http://preview.company.internal:3000/' });
  const steps = Array.isArray(o.steps) ? (o.steps as unknown[]).map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean) : [];
  if (steps.length === 0 || steps.length > MAX_CHECK_STEPS || steps.some((s) => s.length > 500)) {
    errors.push({ field: 'check.steps', message: `1 to ${MAX_CHECK_STEPS} steps, each at most 500 characters` });
  }
  return { preview_url: preview, steps };
}

export function checkSchema(db: Database.Database): void {
  db.exec(`
    -- What a check agent recorded per step, append-only: the newest per step counts.
    CREATE TABLE IF NOT EXISTS run_checks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      step        INTEGER NOT NULL,
      result      TEXT    NOT NULL CHECK (result IN ('passed', 'failed', 'not_checkable')),
      note        TEXT    NOT NULL,
      screenshot  TEXT,
      at          TEXT    NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS run_checks_append_only BEFORE UPDATE ON run_checks
      BEGIN SELECT RAISE(ABORT, 'run_checks is append-only'); END;
  `);
}

/** The built-in action a check run is offered, besides its own. */
export const CHECK_TOOL = {
  name: 'check__record',
  description:
    'Record the result of one check step, right after you did it: passed, failed, or not_checkable (with why). ' +
    'With screenshot: true a screenshot of the page as it is now is attached as evidence. Record every step, in order.',
  input_schema: {
    type: 'object',
    properties: {
      step: { type: 'integer', minimum: 1, maximum: MAX_CHECK_STEPS },
      result: { type: 'string', enum: [...CHECK_RESULTS] },
      note: { type: 'string', maxLength: 1000, description: 'What you saw — for failed: what was expected and what was there.' },
      screenshot: { type: 'boolean' },
    },
    required: ['step', 'result', 'note'],
    additionalProperties: false,
  },
};

/** The run's instructions for a check, added to the system prompt and the goal. */
export function checkBriefing(plan: CheckPlan): { system: string; goal: string } {
  return {
    system:
      `\nYou check an implementation at ${plan.preview_url}. Go through the numbered steps in order in the browser. ` +
      'After each step call check__record with passed, failed or not_checkable and what you saw, with screenshot: true. ' +
      'A step you cannot do (a page missing, an error) is failed or not_checkable — never passed. Do not change anything that is not part of a step. ' +
      'Finish with a short summary; the protocol table is added for you.',
    goal: `\n\nPreview: ${plan.preview_url}\nSteps:\n${plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
  };
}

/** Record one verdict; the answer the model gets. */
export function recordCheck(db: Database.Database, runId: number, plan: CheckPlan, args: Record<string, unknown>, screenshot: string | null, at: string): string {
  const step = args.step;
  const result = args.result;
  if (typeof step !== 'number' || !Number.isInteger(step) || step < 1 || step > plan.steps.length) return JSON.stringify({ error: `step must be from 1 to ${plan.steps.length}` });
  if (!(CHECK_RESULTS as readonly unknown[]).includes(result)) return JSON.stringify({ error: 'result must be passed, failed or not_checkable' });
  const note = typeof args.note === 'string' ? args.note.slice(0, 1000) : '';
  db.prepare('INSERT INTO run_checks (run_id, step, result, note, screenshot, at) VALUES (?, ?, ?, ?, ?, ?)').run(runId, step, result, note, screenshot, at);
  const left = plan.steps.length - (db.prepare('SELECT COUNT(DISTINCT step) AS n FROM run_checks WHERE run_id = ?').get(runId) as { n: number }).n;
  return JSON.stringify({ recorded: step, screenshot, steps_left: left });
}

/** The newest verdict per planned step; null for a step never recorded. */
export function checkVerdicts(db: Database.Database, runId: number, plan: CheckPlan): { step: number; text: string; result: CheckResult | null; note: string; screenshot: string | null }[] {
  checkSchema(db);
  const rows = db.prepare('SELECT step, result, note, screenshot FROM run_checks WHERE run_id = ? ORDER BY id').all(runId) as { step: number; result: CheckResult; note: string; screenshot: string | null }[];
  const latest = new Map(rows.map((r) => [r.step, r]));
  return plan.steps.map((text, i) => {
    const r = latest.get(i + 1);
    return { step: i + 1, text, result: r?.result ?? null, note: r?.note ?? '', screenshot: r?.screenshot ?? null };
  });
}

/** The protocol as Markdown, derived from the rows — what the report carries. */
export function protocolMarkdown(db: Database.Database, runId: number, plan: CheckPlan): string {
  const verdicts = checkVerdicts(db, runId, plan);
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  const count = (r: CheckResult | null) => verdicts.filter((v) => v.result === r).length;
  // Read now, not when the file is loaded: the language is set at start-up.
  const label: Record<CheckResult | 'missing', string> = { passed: t('passed'), failed: t('FAILED{#check}'), not_checkable: t('not checkable'), missing: t('not checked') };
  const lines = [
    `## ${t('Check protocol')}`,
    '',
    t('Preview: {url}', { url: plan.preview_url }),
    t('Result: {passed} passed · {failed} failed · {unclear} not checkable · {missing} not checked', { passed: count('passed'), failed: count('failed'), unclear: count('not_checkable'), missing: count(null) }),
    '',
    `| # | ${t('Step')} | ${t('Result')} | ${t('Observation')} | ${t('Screenshot')} |`,
    '| --- | --- | --- | --- | --- |',
    ...verdicts.map((v) => `| ${v.step} | ${cell(v.text)} | ${label[v.result ?? 'missing']} | ${cell(v.note) || '—'} | ${v.screenshot ? cell(v.screenshot) : '—'} |`),
  ];
  return lines.join('\n');
}
