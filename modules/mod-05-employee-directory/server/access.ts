import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:employee-directory:<level>`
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
export const MODULE_SLUG = 'employee-directory';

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
  // Self-service: one's own record, whatever the level — keeping one's own
  // phone number or emergency contact current is not editing the directory.
  // The paths carry no id; server/profile.ts acts on the signed-in person only.
  { method: 'PUT', path: '/api/me/profile', access: 'view' },
  { method: 'POST', path: '/api/me/profile/requests', access: 'view' },
  { method: 'POST', path: '/api/me/profile/requests/:id/withdraw', access: 'view' },
  // Taking a person out of the records cannot be undone.
  { method: 'POST', path: '/api/employees/:id/erase', access: 'manage' },
  // The last working day ends leave, flexitime and reminders in MOD-11 as well,
  // whose own screen asks for `manage` too: no way around it through here.
  { method: 'POST', path: '/api/employees/:id/offboard', access: 'manage' },
  { method: 'PUT', path: '/api/employees/:id/last-day', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/reactivate', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/last-day/tell', access: 'manage' },
  // Private data and the change requests are HR's to see and decide (`edit`,
  // the level that maintains records); nobody decides their own request
  // (server/profile.ts, mayDecide).
  { method: 'GET', path: '/api/profile-requests', access: 'edit' },
  { method: 'GET', path: '/api/employees/:id/private', access: 'edit' },
  // The AI-apps screen (server/mcp.ts): keeping your own keys is anyone's,
  // switching MCP on and seeing everyone's keys and calls is the admin's.
  ...MCP_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
