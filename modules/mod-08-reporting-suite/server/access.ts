import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:reporting-suite:<level>`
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
export const MODULE_SLUG = 'reporting-suite';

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
  // A report is hand-written SQL against the source database.
  { method: 'POST', path: '/api/reports', access: 'manage' },
  // Changes that SQL.
  { method: 'PUT', path: '/api/reports/:id', access: 'manage' },
  // Removes a report other people read.
  { method: 'DELETE', path: '/api/reports/:id', access: 'manage' },
  // Runs arbitrary SQL that is not yet a saved report.
  { method: 'POST', path: '/api/preview', access: 'manage' },
  // Runs a saved report; reads only.
  { method: 'POST', path: '/api/reports/:id/run', access: 'view' },
  // Pivots a saved report; reads only.
  { method: 'POST', path: '/api/reports/:id/pivot', access: 'view' },
  // Renders a chart of a saved report; reads only.
  { method: 'POST', path: '/api/reports/:id/chart-preview', access: 'view' },
  // A GET, but it hands out a URL that shows the chart to anyone, with no
  // session and no expiry — publishing, not reading.
  { method: 'GET', path: '/api/charts/:id/embed', access: 'edit' },
  // The time zone every relative date and every schedule is read in.
  { method: 'PUT', path: '/api/settings', access: 'manage' },
  // A threshold on a figure is the person's own — any level that may read the
  // report may ask to be told; removing touches only their own (alerts.ts).
  { method: 'POST', path: '/api/reports/:id/alerts', access: 'view' },
  { method: 'DELETE', path: '/api/alerts/:id', access: 'view' },
  // The AI-apps screen (server/mcp.ts): keeping your own keys is anyone's,
  // switching MCP on and seeing everyone's keys and calls is the admin's.
  ...MCP_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
