import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';
import { STACK_ACCESS_RULES } from './stack.js';
import { CONNECTOR_ACCESS_RULES } from './connector-admin.js';
import { SCREEN_ACCESS_RULES } from './screens.js';
import { AGENT_MODULE_ACCESS_RULES } from './agent-modules.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:ai-agents:<level>`
 * (or `module:*:<level>`, or `platform:admin`, which means `manage`). The local
 * admin login always manages. `auth.ts` holds every request under /api against
 * this policy before any route runs:
 *
 *   - reading (GET) needs `view`,
 *   - anything else needs `edit`,
 *   - unless a rule below says otherwise.
 *
 * So a new route is protected by default. A rule is only needed where the
 * default is wrong — a POST that merely reads, or an action consequential
 * enough to need `manage`. Paths are written exactly as on the route.
 */

/** This module's slug in `modules/registry.json`, and in its PS-01 permissions. */
export const MODULE_SLUG = 'ai-agents';

export const ACCESS_RULES: readonly AccessRule[] = [
  // Signing out is never refused, whatever the level.
  { method: 'POST', path: '/api/logout', access: 'view' },
  // Nor is signing yourself out everywhere (auth.ts: sessionRoutes). Seeing
  // who is signed in, and ending someone else's sessions, is for managers.
  { method: 'POST', path: '/api/sessions/sign-out-everywhere', access: 'view' },
  { method: 'GET', path: '/api/sessions', access: 'manage' },
  { method: 'POST', path: '/api/sessions/revoke', access: 'manage' },
  // Who changed what (server/change-log.ts) shows colleagues' work.
  { method: 'GET', path: '/api/change-log', access: 'manage' },
  // `view`: use the company's published agents for oneself — one's own
  // execution, schedule and runs (docs/AI-AGENTS-PLAN.md § 11). Whose
  // execution, run or report it is, server/ownership.ts and the domain decide.
  { method: 'POST', path: '/api/agents/:id/use', access: 'view' },
  { method: 'PATCH', path: '/api/executions/:id', access: 'view' },
  { method: 'POST', path: '/api/executions/:id/run', access: 'view' },
  { method: 'POST', path: '/api/runs/:id/cancel', access: 'view' },
  { method: 'POST', path: '/api/runs/:id/resume', access: 'view' },
  { method: 'POST', path: '/api/reports/:id/share', access: 'view' },
  { method: 'POST', path: '/api/reports/:id/keep', access: 'view' },
  { method: 'DELETE', path: '/api/reports/:id', access: 'view' },
  // Saying no to what one's own agent proposes is harmless; carrying it out
  // (approve) changes something with one's own rights, so it needs `edit`.
  // Confirming records what happened already; it sends nothing either.
  { method: 'POST', path: '/api/proposals/:id/reject', access: 'view' },
  { method: 'POST', path: '/api/proposals/:id/confirm', access: 'view' },
  // `edit` (the default for writes): set up, change and publish one's own agents.
  // `manage`: take a published agent out of the catalogue.
  { method: 'POST', path: '/api/agents/:id/withdraw', access: 'manage' },
  // The AI-apps screen (server/mcp.ts): own keys for everyone, switching on for the admin.
  ...MCP_ACCESS_RULES,
  // The stack's one MCP address (server/stack.ts): "Meine KI-Apps" for
  // everyone, offering modules and allowing apps for the admin.
  ...STACK_ACCESS_RULES,
  // Connectors outside the stack (server/connector-admin.ts): anyone may
  // request one and connect their own account; ONLY `manage` sets up,
  // approves and withdraws — fixed, not configurable.
  ...CONNECTOR_ACCESS_RULES,
  // The browser's screen (server/screens.ts): one's own run's browser, at `view`.
  ...SCREEN_ACCESS_RULES,
  // Which modules agents may use (server/agent-modules.ts): only `manage` switches one on.
  ...AGENT_MODULE_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
