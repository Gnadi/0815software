/**
 * MOD-18 AI Agents — the wire contract shared by server and client.
 */

import { msg } from './i18n.js';

export interface FieldError {
  field: string;
  message: string;
}

/**
 * When an execution runs. `cron` carries its own time zone (a five-field
 * expression, optionally prefixed `CRON_TZ=<zone> `), so "7:45 on weekdays"
 * stays 7:45 across the change to summer time.
 */
export type Schedule =
  | { kind: 'manual' }
  | { kind: 'once'; at: string }
  | { kind: 'cron'; cron: string }
  /** When a module records `action` (shared/events.ts), through PS-07 and PS-02. */
  | { kind: 'event'; module: string; action: string };

export const VISIBILITIES = ['private', 'published'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** What an agent is: its current version. Editing makes a new version. */
export interface AgentDefinition {
  title: string;
  /** One sentence: what should be different afterwards. */
  goal: string;
  /** How to go about it — the model's instructions. */
  instructions: string;
  /**
   * A PS-04 approved model, or 0 for the demo model (only without PS-04).
   * Null when the agent names a class (`tier`) instead.
   */
  model_id: number | null;
  /**
   * A class of models (PS-04 `/api/tiers`): the admin orders the models of
   * each class, local ones first, and PS-04 falls back to the next only when
   * one is unreachable. What a new agent gets by default — it keeps working
   * when the admin swaps the model behind the class.
   */
  tier?: Tier | null;
  /** Connector actions the agent may use, by name (`mod-03.stock_low`). None yet in this phase. */
  tools: string[];
  /** Highest cost of one run, in cents. Null = no limit of its own. */
  run_budget_cents: number | null;
  /** The schedule a new execution starts with. */
  default_schedule: Schedule;
  /** A check agent (server/checks.ts): the preview it tests and the steps; absent for any other agent. */
  check?: CheckPlan | null;
}

/** "Check an implementation": one preview address and steps in everyday language. */
export interface CheckPlan {
  preview_url: string;
  steps: string[];
}

export type CheckResult = 'passed' | 'failed' | 'not_checkable';

export interface Agent extends AgentDefinition {
  id: number;
  owner: string;
  visibility: Visibility;
  version: number;
  /** Set when someone with `manage` took a published agent out of the catalogue. */
  withdrawn: { at: string; by: string } | null;
  created_at: string;
  updated_at: string;
}

/** One person's use of an agent: their own schedule, their own rights, their version. */
export interface Execution {
  id: number;
  agent_id: number;
  person: string;
  /** The agent version this person runs — adopted on purpose, never slipped in. */
  version: number;
  schedule: Schedule;
  paused: boolean;
  created_at: string;
}

export interface ExecutionView extends Execution {
  agent_title: string;
  /** The agent's newest version, when it is newer than this execution's. */
  newer_version: number | null;
  /** Derived from the schedule; null for manual, a past once, or a paused one. */
  next_run_at: string | null;
  last_run: RunSummary | null;
  /** This calendar month (UTC), in cents, rounded up. */
  cost_this_month_cents: number;
}

export const RUN_STATUSES = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_TRIGGERS = ['schedule', 'manual', 'trial', 'event'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

export interface RunSummary {
  id: number;
  execution_id: number;
  agent_id: number;
  agent_title: string;
  version: number;
  person: string;
  trigger: RunTrigger;
  scheduled_for: string | null;
  /** Derived from the run's events, newest wins. */
  status: RunStatus;
  /** Why it failed or was cancelled. */
  reason: string | null;
  created_at: string;
  finished_at: string | null;
  /** Σ steps, in cents, rounded up. */
  cost_cents: number;
  report_id: number | null;
}

export interface RunStep {
  seq: number;
  kind: 'model' | 'tool';
  /** The model's label, or the action's name. */
  name: string;
  /** Null once RUN_RETENTION_DAYS have passed: who, when, tokens and cost stay. */
  input: string | null;
  output: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  cost_microcents: number;
  at: string;
}

/**
 * proposed → approved → executed | failed (and approved again) | unknown;
 * proposed → rejected. `unknown`: it was sent and no answer came back, so it
 * may have been carried out — its person checks, then confirms it, sends it
 * again or rejects it.
 */
export type ProposalStatus = 'proposed' | 'approved' | 'rejected' | 'executed' | 'failed' | 'unknown';

/** Kept as the outcome when its person confirmed it: the one outcome that is our sentence, not what a system outside answered. */
export const CONFIRMED_BY_PERSON = msg('Confirmed by its person: it was carried out, the answer was lost');

/** What an agent wanted to change, waiting for its person (server/proposals.ts). */
export interface ProposalDetail {
  id: number;
  run_id: number;
  agent_title: string;
  person: string;
  /** `<prefix>.<name>`, e.g. `m365.mail_draft`. */
  action: string;
  title: string;
  /** As the model proposed them; null once RUN_RETENTION_DAYS have passed. */
  arguments: Record<string, unknown> | null;
  /** As the person approved them, if they did. */
  final_arguments: Record<string, unknown> | null;
  /** Derived from the events, newest wins. */
  status: ProposalStatus;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
  events: { type: ProposalStatus; detail: Record<string, unknown> | null; actor: string; at: string }[];
}

export interface RunDetail extends RunSummary {
  steps: RunStep[];
  events: { type: string; reason: string | null; at: string; actor: string }[];
  /** For a run an event started: which record, in which module (server/events.ts). */
  cause: { module: string; action: string; resource: string; at: string } | null;
  files: RunFile[];
}

/** A file a run's browser downloaded after its person's yes, attached to the run's report. */
export interface RunFile {
  id: number;
  name: string;
  type: string;
  size: number;
  sha256: string;
  created_at: string;
}

export const REPORT_VISIBILITIES = ['private', 'people', 'all'] as const;
export type ReportVisibility = (typeof REPORT_VISIBILITIES)[number];

export interface Report {
  id: number;
  run_id: number;
  agent_id: number;
  agent_title: string;
  owner: string;
  title: string;
  /** Markdown. Never changed: a new run makes a new report. */
  content: string;
  visibility: ReportVisibility;
  shared_with: string[];
  kept: boolean;
  created_at: string;
  /** What its run's browser downloaded (only on the single report, not in lists). */
  files?: RunFile[];
}

/** A model a person can choose for an agent. */
export const TIERS = ['small', 'medium', 'large'] as const;
export type Tier = (typeof TIERS)[number];

/** A class with at least one model the admin ordered into it. */
export interface TierChoice {
  tier: Tier;
  /** The models behind it, in the order PS-04 tries them. */
  models: string[];
  /** True when the first model runs on this server (PS-14): no cost per call, slower. */
  local: boolean;
}

export interface ModelChoice {
  id: number;
  label: string;
  personal_data: boolean;
  supports_tools: boolean;
  /** True for the built-in demo model, used only when no PS-04 is configured. */
  demo: boolean;
  /** Runs on this server (PS-14): no cost per call, slower, fewer actions at once. */
  local?: boolean;
}

/** Who is signed in, and what they may do here. */
export interface Me {
  username: string;
  access: 'view' | 'edit' | 'manage';
}
