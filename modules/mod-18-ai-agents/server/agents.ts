import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import type { Agent, AgentDefinition, Execution, ExecutionView, FieldError, RunSummary, Schedule, Tier, Visibility } from '../shared/types.js';
import { CronError, latestDue, nextAfter, parseCron } from './cron.js';
import { eventTypeOf } from '../shared/events.js';
import { validateCheck } from './checks.js';
import { mayChangeAgent, maySeeAgent } from './ownership.js';
import { msg } from '../shared/i18n.js';

/** A refusal the API maps to a status code and `{ error, details }`. */
export class DomainError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: FieldError[],
  ) {
    super(message);
  }
}

export const nowIso = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Goals an agent must not take on. Ranking applicants, rating staff, deciding
 * on dismissals are high-risk AI under the AI Act (Annex III no. 4); an agent
 * here prepares and summarizes, it does not judge people at work. A word
 * list is a coarse net — the README states the boundary, this catches the
 * obvious asks at the form, where a person reads the refusal.
 */
const HR_DECISIONS = [
  /bewerber(innen)?\s*(aus)?(wählen|auswahl|bewerten|ranking|sortieren|vorsortieren)/i,
  /\b(rank|rate|score|screen|shortlist)\w*\s+(the\s+)?(applicants|candidates|employees|staff)/i,
  /(leistungsbewertung|mitarbeiterbewertung|mitarbeiter\s*bewerten|kündigung\w*\s*(vorschlagen|entscheiden|auswählen))/i,
];

export const MAX_TOOLS = 40;
const MIN_INTERVAL_MS = 15 * 60_000;

function text(raw: unknown, field: string, max: number, errors: FieldError[], required = true): string {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if ((required && v === '') || v.length > max) errors.push({ field, message: `${field} is required (max ${max} characters)` });
  return v;
}

export function validateSchedule(raw: unknown, field: string, errors: FieldError[]): Schedule {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o.kind === 'manual') return { kind: 'manual' };
  if (o.kind === 'once') {
    const at = typeof o.at === 'string' ? Date.parse(o.at) : NaN;
    if (Number.isNaN(at)) errors.push({ field: `${field}.at`, message: 'must be a date and time' });
    return { kind: 'once', at: Number.isNaN(at) ? '' : nowIso(at) };
  }
  if (o.kind === 'cron') {
    const cron = typeof o.cron === 'string' ? o.cron.trim() : '';
    try {
      const parsed = parseCron(cron);
      const first = nextAfter(parsed, Date.now());
      const second = first === null ? null : nextAfter(parsed, first);
      if (first === null) errors.push({ field: `${field}.cron`, message: 'never fires' });
      // Every minute is a loop, not a schedule: the cheapest model still costs
      // money at 43,200 runs a month.
      else if (second !== null && second - first < MIN_INTERVAL_MS) errors.push({ field: `${field}.cron`, message: 'runs more often than every 15 minutes' });
    } catch (err) {
      errors.push({ field: `${field}.cron`, message: err instanceof CronError ? err.message : 'is not a cron expression' });
    }
    return { kind: 'cron', cron };
  }
  if (o.kind === 'event') {
    const module = typeof o.module === 'string' ? o.module : '';
    const action = typeof o.action === 'string' ? o.action : '';
    if (!eventTypeOf(module, action)) errors.push({ field: `${field}.action`, message: 'is not an event that can start an agent' });
    return { kind: 'event', module, action };
  }
  errors.push({ field: `${field}.kind`, message: 'must be manual, once, cron or event' });
  return { kind: 'manual' };
}

/**
 * An event names a record; an agent that cannot read that module would start,
 * learn nothing, and spend money saying so. So it must use one of its actions.
 */
function readsEventModule(schedule: Schedule, tools: readonly string[], field: string, errors: FieldError[]): void {
  if (schedule.kind !== 'event' || errors.some((e) => e.field.startsWith(field))) return;
  if (!tools.some((t) => t.startsWith(`${schedule.module}.`))) {
    errors.push({ field: `${field}.module`, message: 'the agent uses no action of this module, so it could not read what happened' });
  }
}

/**
 * What the person confirmed in the form, checked. Nothing is saved that did
 * not pass through here (invariant 9): the interview only fills the form.
 */
export function validateDefinition(
  input: Record<string, unknown>,
  knownModels: ReadonlySet<number>,
  knownActions: ReadonlySet<string> = new Set(),
  knownTiers: ReadonlySet<string> = new Set(),
): AgentDefinition {
  const errors: FieldError[] = [];
  const title = text(input.title, msg('title'), 120, errors);
  const goal = text(input.goal, msg('goal'), 1000, errors);
  const instructions = text(input.instructions, msg('instructions'), 8000, errors, false);
  if ([goal, instructions, title].some((t) => HR_DECISIONS.some((re) => re.test(t)))) {
    errors.push({ field: 'goal', message: 'Agents do not take decisions about people at work (applicants, ratings, dismissals) — that is high-risk AI under the AI Act' });
  }
  // A class or a model, never both: with both, which one runs would be a
  // rule nobody can see in the form.
  const tier = input.tier === undefined || input.tier === null ? null : input.tier;
  const modelId = tier === null ? input.model_id : null;
  if (tier !== null) {
    if (typeof tier !== 'string' || !knownTiers.has(tier)) errors.push({ field: 'model_id', message: 'must be a class with an approved model in it' });
  } else if (typeof modelId !== 'number' || !Number.isInteger(modelId) || !knownModels.has(modelId)) {
    errors.push({ field: 'model_id', message: 'must be one of the approved models' });
  }
  let tools: string[] = [];
  if (input.tools !== undefined) {
    if (!Array.isArray(input.tools) || input.tools.length > MAX_TOOLS || !input.tools.every((t) => typeof t === 'string' && /^[a-z0-9-]+\.[a-z0-9_]+$/.test(t))) {
      errors.push({ field: 'tools', message: `must be at most ${MAX_TOOLS} action names like “inventory-management.stock_low”` });
    } else tools = [...new Set(input.tools as string[])].sort();
    // Only what the person may give it now: the modules said so (server/connectors.ts).
    const unknown = tools.filter((t) => !knownActions.has(t));
    if (unknown.length) errors.push({ field: 'tools', message: `not available to you here: ${unknown.join(', ')}` });
  }
  let budget: number | null = null;
  if (input.run_budget_cents !== undefined && input.run_budget_cents !== null) {
    const b = input.run_budget_cents;
    if (typeof b !== 'number' || !Number.isInteger(b) || b < 1 || b > 100_000) errors.push({ field: 'run_budget_cents', message: 'must be from 1 to 100000 cents, or empty' });
    else budget = b;
  }
  const schedule = validateSchedule(input.default_schedule ?? { kind: 'manual' }, 'default_schedule', errors);
  readsEventModule(schedule, tools, 'default_schedule', errors);
  const check = validateCheck(input.check, errors);
  // A check needs a browser that takes screenshots; without one it could not show anything.
  if (check && !tools.some((t) => t.endsWith('.screenshot'))) errors.push({ field: 'check', message: 'a check agent needs the browser actions, screenshot among them' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  return { title, goal, instructions, model_id: modelId as number | null, ...(tier !== null ? { tier: tier as Tier } : {}), tools, run_budget_cents: budget, default_schedule: schedule, ...(check ? { check } : {}) };
}

interface AgentRow {
  id: number;
  owner: string;
  visibility: Visibility;
  version: number;
  definition: string;
  withdrawn_at: string | null;
  withdrawn_by: string | null;
  created_at: string;
  updated_at: string;
}

function toAgent(row: AgentRow): Agent {
  return {
    ...(JSON.parse(row.definition) as AgentDefinition),
    id: row.id,
    owner: row.owner,
    visibility: row.visibility,
    version: row.version,
    withdrawn: row.withdrawn_at ? { at: row.withdrawn_at, by: row.withdrawn_by! } : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function event(db: Database.Database, agentId: number, type: string, actor: string, detail: unknown = null): void {
  db.prepare('INSERT INTO agent_events (agent_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)').run(
    agentId,
    type,
    detail === null ? null : JSON.stringify(detail),
    actor,
    nowIso(),
  );
}

export function agentRow(db: Database.Database, id: number): Agent {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined;
  if (!row) throw new DomainError(404, 'Agent not found');
  return toAgent(row);
}

/** One agent, if the person may see it — 404 otherwise, like a missing one. */
export function getAgent(db: Database.Database, id: number, actor: string, level: AccessLevel): Agent {
  const agent = agentRow(db, id);
  if (!maySeeAgent(agent, actor, level)) throw new DomainError(404, 'Agent not found');
  return agent;
}

export function definitionAt(db: Database.Database, agentId: number, version: number): AgentDefinition {
  const row = db.prepare('SELECT definition FROM agent_versions WHERE agent_id = ? AND version = ?').get(agentId, version) as { definition: string } | undefined;
  if (!row) throw new DomainError(404, 'Agent version not found');
  return JSON.parse(row.definition) as AgentDefinition;
}

/**
 * `mine`: the person's own agents. `catalogue`: published ones that were not
 * withdrawn — the company's. `all` is for `manage`, who may pause anything.
 */
export function listAgents(db: Database.Database, actor: string, level: AccessLevel, scope: 'mine' | 'catalogue' | 'all'): Agent[] {
  const rows = db.prepare('SELECT * FROM agents ORDER BY updated_at DESC, id DESC').all() as AgentRow[];
  return rows
    .map(toAgent)
    .filter((a) =>
      scope === 'mine' ? a.owner === actor : scope === 'catalogue' ? a.visibility === 'published' && a.withdrawn === null : level === 'manage',
    );
}

/** Save a new agent, with the owner's own execution on its default schedule. */
export function createAgent(db: Database.Database, def: AgentDefinition, actor: string): { agent: Agent; execution: Execution } {
  return db.transaction(() => {
    const at = nowIso();
    const info = db
      .prepare("INSERT INTO agents (owner, visibility, version, definition, created_at, updated_at) VALUES (?, 'private', 1, ?, ?, ?)")
      .run(actor, JSON.stringify(def), at, at);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO agent_versions (agent_id, version, definition, created_at, created_by) VALUES (?, 1, ?, ?, ?)').run(id, JSON.stringify(def), at, actor);
    event(db, id, 'created', actor, { version: 1 });
    const execution = createExecution(db, id, actor, 1, def.default_schedule);
    return { agent: agentRow(db, id), execution };
  })();
}

/**
 * A change is a new version. The execution of whoever made it moves to it at
 * once if they own the agent; every other stays where it is and sees "a newer
 * version is available", so an edit never slips into someone else's runs. That
 * goes for the owner too when an admin made the change: it would run with the
 * owner's rights, mailbox and sign-ins, on instructions they never read.
 */
export function updateAgent(db: Database.Database, id: number, def: AgentDefinition, actor: string, level: AccessLevel): Agent {
  const agent = getAgent(db, id, actor, level);
  if (!mayChangeAgent(agent, actor, level)) throw new DomainError(403, 'Only the owner (or an admin) changes an agent');
  return db.transaction(() => {
    const version = agent.version + 1;
    const at = nowIso();
    db.prepare('UPDATE agents SET definition = ?, version = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(def), version, at, id);
    db.prepare('INSERT INTO agent_versions (agent_id, version, definition, created_at, created_by) VALUES (?, ?, ?, ?, ?)').run(id, version, JSON.stringify(def), at, actor);
    if (actor === agent.owner) db.prepare('UPDATE executions SET version = ? WHERE agent_id = ? AND person = ?').run(version, id, actor);
    event(db, id, 'changed', actor, { version });
    return agentRow(db, id);
  })();
}

export function setVisibility(db: Database.Database, id: number, visibility: Visibility, actor: string, level: AccessLevel): Agent {
  const agent = getAgent(db, id, actor, level);
  // Publishing is the owner's decision (decided: no approval switch). The
  // admin's tool is withdrawing, below.
  if (agent.owner !== actor) throw new DomainError(403, 'Only the owner publishes an agent');
  if (agent.withdrawn && visibility === 'published') throw new DomainError(409, 'This agent was withdrawn from the catalogue by an admin');
  db.transaction(() => {
    db.prepare('UPDATE agents SET visibility = ?, updated_at = ? WHERE id = ?').run(visibility, nowIso(), id);
    event(db, id, visibility === 'published' ? 'published' : 'unpublished', actor);
  })();
  return agentRow(db, id);
}

/** `manage` takes a published agent out of the catalogue; existing executions keep running as their people chose. */
export function withdrawAgent(db: Database.Database, id: number, actor: string, reason: string): Agent {
  const agent = agentRow(db, id);
  if (agent.visibility !== 'published') throw new DomainError(409, 'Only a published agent can be withdrawn');
  if (agent.withdrawn) return agent;
  const at = nowIso();
  db.transaction(() => {
    db.prepare('UPDATE agents SET withdrawn_at = ?, withdrawn_by = ?, updated_at = ? WHERE id = ?').run(at, actor, at, id);
    event(db, id, 'withdrawn', actor, { reason });
  })();
  return agentRow(db, id);
}

/**
 * May `person` still run this agent? Their own always; someone else's only
 * while it is published and not withdrawn — taking it out of the catalogue
 * stops it for everyone who took it from there.
 */
export function runnableBy(db: Database.Database, agentId: number, person: string): boolean {
  const agent = agentRow(db, agentId);
  return agent.owner === person || (agent.visibility === 'published' && agent.withdrawn === null);
}

export function agentHistory(db: Database.Database, id: number) {
  return (db.prepare('SELECT type, detail, actor, at FROM agent_events WHERE agent_id = ? ORDER BY id').all(id) as { type: string; detail: string | null; actor: string; at: string }[]).map((e) => ({
    ...e,
    detail: e.detail === null ? null : (JSON.parse(e.detail) as unknown),
  }));
}

// ── Executions ──────────────────────────────────────────────────────────────

interface ExecutionRow {
  id: number;
  agent_id: number;
  person: string;
  version: number;
  schedule: string;
  schedule_since: string;
  paused: number;
  created_at: string;
}

function toExecution(row: ExecutionRow): Execution {
  return {
    id: row.id,
    agent_id: row.agent_id,
    person: row.person,
    version: row.version,
    schedule: JSON.parse(row.schedule) as Schedule,
    paused: row.paused === 1,
    created_at: row.created_at,
  };
}

export function executionRow(db: Database.Database, id: number): Execution & { schedule_since: string } {
  const row = db.prepare('SELECT * FROM executions WHERE id = ?').get(id) as ExecutionRow | undefined;
  if (!row) throw new DomainError(404, 'Execution not found');
  return { ...toExecution(row), schedule_since: row.schedule_since };
}

function createExecution(db: Database.Database, agentId: number, person: string, version: number, schedule: Schedule): Execution {
  const at = nowIso();
  const info = db
    .prepare('INSERT INTO executions (agent_id, person, version, schedule, schedule_since, paused, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
    .run(agentId, person, version, JSON.stringify(schedule), at, at);
  return executionRow(db, Number(info.lastInsertRowid));
}

/**
 * "Use it for me": a published agent becomes the person's own execution —
 * their schedule, their rights at run time. The author shares the idea,
 * never their access.
 */
export function adoptAgent(db: Database.Database, agentId: number, actor: string, level: AccessLevel): Execution {
  const agent = getAgent(db, agentId, actor, level);
  if (agent.owner !== actor && (agent.visibility !== 'published' || agent.withdrawn)) throw new DomainError(404, 'Agent not found');
  const existing = db.prepare('SELECT id FROM executions WHERE agent_id = ? AND person = ?').get(agentId, actor) as { id: number } | undefined;
  if (existing) throw new DomainError(409, 'You already use this agent');
  const execution = createExecution(db, agentId, actor, agent.version, agent.default_schedule);
  event(db, agentId, 'adopted', actor, { execution: execution.id, version: agent.version });
  return execution;
}

/** Change one's own execution: schedule, pause, or move to the newest version. */
export function updateExecution(
  db: Database.Database,
  id: number,
  input: Record<string, unknown>,
  actor: string,
  level: AccessLevel,
): Execution {
  const execution = executionRow(db, id);
  const own = execution.person === actor;
  // `manage` may pause anyone's (a runaway agent); everything else is the person's own.
  const onlyPause = Object.keys(input).every((k) => k === 'paused') && input.paused === true;
  if (!own && !(level === 'manage' && onlyPause)) throw new DomainError(404, 'Execution not found');
  const errors: FieldError[] = [];
  const sets: string[] = [];
  const values: unknown[] = [];
  if ('schedule' in input) {
    const schedule = validateSchedule(input.schedule, 'schedule', errors);
    readsEventModule(schedule, definitionAt(db, execution.agent_id, execution.version).tools, 'schedule', errors);
    sets.push('schedule = ?', 'schedule_since = ?');
    values.push(JSON.stringify(schedule), nowIso());
  }
  if ('paused' in input) {
    if (typeof input.paused !== 'boolean') errors.push({ field: 'paused', message: 'must be true or false' });
    sets.push('paused = ?');
    values.push(input.paused ? 1 : 0);
  }
  if (input.adopt_version === true) {
    const agent = agentRow(db, execution.agent_id);
    if (agent.owner !== actor && (agent.visibility !== 'published' || agent.withdrawn)) {
      throw new DomainError(409, 'This agent is no longer published — the version you run stays');
    }
    sets.push('version = ?');
    values.push(agent.version);
  }
  if (errors.length) throw new DomainError(422, 'Validation failed', errors);
  if (sets.length === 0) return execution;
  db.prepare(`UPDATE executions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  const after = executionRow(db, id);
  event(db, execution.agent_id, 'execution.changed', actor, { execution: id, schedule: after.schedule, paused: after.paused, version: after.version });
  return after;
}

/** When the schedule fires next, from now; null when it will not on its own. */
export function nextRunAt(execution: Execution, hasRunFor: (slot: string) => boolean, now = Date.now()): string | null {
  if (execution.paused) return null;
  const s = execution.schedule;
  if (s.kind === 'once') return hasRunFor(s.at) ? null : s.at;
  if (s.kind === 'cron') {
    const next = nextAfter(parseCron(s.cron), now);
    return next === null ? null : nowIso(next);
  }
  return null;
}

/** The slot a tick should run now, if any: the latest one due since the schedule was set. */
export function dueSlot(execution: Execution & { schedule_since: string }, lastSlot: string | null, now = Date.now()): string | null {
  if (execution.paused) return null;
  const s = execution.schedule;
  if (s.kind === 'once') return Date.parse(s.at) <= now && lastSlot !== s.at ? s.at : null;
  if (s.kind !== 'cron') return null;
  const since = Math.max(Date.parse(execution.schedule_since), lastSlot ? Date.parse(lastSlot) : 0);
  const due = latestDue(parseCron(s.cron), since, now);
  return due === null ? null : nowIso(due);
}

export function executionsOf(db: Database.Database, person: string): Execution[] {
  return (db.prepare('SELECT * FROM executions WHERE person = ? ORDER BY id').all(person) as ExecutionRow[]).map(toExecution);
}

export function executionView(
  db: Database.Database,
  execution: Execution,
  lastRun: (executionId: number) => RunSummary | null,
  costThisMonth: (executionId: number) => number,
): ExecutionView {
  const agent = agentRow(db, execution.agent_id);
  const slot = db.prepare('SELECT 1 FROM runs WHERE execution_id = ? AND scheduled_for = ?');
  return {
    ...execution,
    agent_title: agent.title,
    newer_version: agent.version > execution.version ? agent.version : null,
    next_run_at: nextRunAt(execution, (at) => slot.get(execution.id, at) !== undefined),
    last_run: lastRun(execution.id),
    cost_this_month_cents: costThisMonth(execution.id),
  };
}
