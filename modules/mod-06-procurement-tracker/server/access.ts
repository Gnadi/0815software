import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:procurement-tracker:<level>`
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
export const MODULE_SLUG = 'procurement-tracker';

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
  // Signs off an approval tier.
  { method: 'POST', path: '/api/pos/:id/approvals', access: 'manage' },
  // Rejects at an approval tier.
  { method: 'POST', path: '/api/pos/:id/reject', access: 'manage' },
  // The matching tolerance decides which invoices are paid without a person
  // releasing them; the receiving warehouse where stock lands. The office's.
  { method: 'PUT', path: '/api/settings/matching', access: 'manage' },
  // Erasing a supplier's contact person cannot be undone, and looking first
  // lists the documents that may name them.
  { method: 'GET', path: '/api/suppliers/:id/erasure', access: 'manage' },
  { method: 'POST', path: '/api/suppliers/:id/erase-contact', access: 'manage' },
  // The AI-apps screen (server/mcp.ts): keeping your own keys is anyone's,
  // switching MCP on and seeing everyone's keys and calls is the admin's.
  ...MCP_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
