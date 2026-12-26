import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:admin-dashboard:<level>`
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
export const MODULE_SLUG = 'admin-dashboard';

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
  // Deletes many records in one request.
  { method: 'POST', path: '/api/:resource/bulk-delete', access: 'manage' },
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
