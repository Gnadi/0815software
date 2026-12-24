import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:support-tickets:<level>`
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
export const MODULE_SLUG = 'support-tickets';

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
  // Filling a canned response for a ticket only reads.
  { method: 'POST', path: '/api/tickets/:ref/canned/:id/render', access: 'view' },
  // How the desk runs is a manager's: the SLA policy, the settings (ratings,
  // replies by email, the mailbox), the team and its canned responses. Agents
  // (`edit`) work tickets within them.
  { method: 'PUT', path: '/api/sla-policy', access: 'manage' },
  { method: 'PUT', path: '/api/settings', access: 'manage' },
  { method: 'POST', path: '/api/agents', access: 'manage' },
  // Erasing a requester cannot be undone; looking first lists all they ever filed.
  { method: 'POST', path: '/api/erasures', access: 'manage' },
  { method: 'POST', path: '/api/erasures/preview', access: 'manage' },
  { method: 'PUT', path: '/api/agents/:id', access: 'manage' },
  { method: 'POST', path: '/api/canned-responses', access: 'manage' },
  { method: 'PUT', path: '/api/canned-responses/:id', access: 'manage' },
  { method: 'DELETE', path: '/api/canned-responses/:id', access: 'manage' },
  // The mailbox page lists PS-05's mailbox connections, and polling or
  // testing it reaches the mail server.
  { method: 'GET', path: '/api/mailbox', access: 'manage' },
  { method: 'POST', path: '/api/mailbox/test', access: 'manage' },
  { method: 'POST', path: '/api/mailbox/poll', access: 'manage' },
  // The AI-apps screen (server/mcp.ts): keeping your own keys is anyone's,
  // switching MCP on and seeing everyone's keys and calls is the admin's.
  ...MCP_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
