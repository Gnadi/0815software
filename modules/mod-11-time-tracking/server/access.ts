import { compileAccessPolicy, type AccessRule } from '@0815software/platform-clients';
import { MCP_ACCESS_RULES } from './mcp.js';

/**
 * Who may do what in this module — the one file to read, and the one to change.
 *
 * People get a level here from PS-01 Identity: `module:time-tracking:<level>`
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
export const MODULE_SLUG = 'time-tracking';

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
  // Approval locks a week for payroll and billing.
  { method: 'POST', path: '/api/timesheets/approve', access: 'manage' },
  // The other half of approving.
  { method: 'POST', path: '/api/timesheets/reject', access: 'manage' },
  // Who works here, what they work on and at what rate is the office's to
  // maintain; `edit` records time against it. Which ROWS of time an editor may
  // write — only their own — is server/ownership.ts, because it depends on the row.
  { method: 'POST', path: '/api/employees', access: 'manage' },
  { method: 'PUT', path: '/api/employees/:id', access: 'manage' },
  { method: 'DELETE', path: '/api/employees/:id', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/erase', access: 'manage' },
  { method: 'POST', path: '/api/projects', access: 'manage' },
  { method: 'POST', path: '/api/projects/import-offer', access: 'manage' },
  { method: 'PUT', path: '/api/projects/:id', access: 'manage' },
  { method: 'DELETE', path: '/api/projects/:id', access: 'manage' },
  { method: 'POST', path: '/api/projects/:id/tasks', access: 'manage' },
  { method: 'PUT', path: '/api/tasks/:id', access: 'manage' },
  { method: 'DELETE', path: '/api/tasks/:id', access: 'manage' },
  // Leave: deciding, the entitlement ledger and the holiday calendar are the
  // office's. Requesting and withdrawing one's own is `edit`; whose leave an
  // editor may touch is server/leave.ts (mayActFor), and nobody decides their
  // own request even with `manage` (mayDecide).
  { method: 'POST', path: '/api/leave/requests/:id/approve', access: 'manage' },
  { method: 'POST', path: '/api/leave/requests/:id/reject', access: 'manage' },
  { method: 'POST', path: '/api/leave/requests/:id/correct', access: 'manage' },
  { method: 'POST', path: '/api/leave/requests/:id/certificate', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/entitlements', access: 'manage' },
  { method: 'PUT', path: '/api/leave/settings', access: 'manage' },
  // Working time: the schedule is the contract, and what enters or leaves a
  // flexitime account besides the days themselves (opening balance,
  // corrections, overtime paid out) is the office's decision.
  { method: 'POST', path: '/api/employees/:id/schedules', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/schedules/remove', access: 'manage' },
  { method: 'POST', path: '/api/employees/:id/flex-entries', access: 'manage' },
  // Planning: who does what by when, estimates and milestones are the office's.
  // Moving a task across the board is `edit` — and only one's own task, which
  // depends on the row: server/ownership.ts (mayMoveTask).
  { method: 'PUT', path: '/api/tasks/:id/plan', access: 'manage' },
  { method: 'POST', path: '/api/projects/:id/milestones', access: 'manage' },
  { method: 'PUT', path: '/api/milestones/:id', access: 'manage' },
  { method: 'DELETE', path: '/api/milestones/:id', access: 'manage' },
  // The timer and the reminders: starting, stopping and discarding a timer is
  // `edit` (one's own — server/ownership.ts, as for an entry). Who is on the
  // clock right now, the time zone and what reminders go out are the office's.
  { method: 'GET', path: '/api/timers', access: 'manage' },
  { method: 'PUT', path: '/api/settings/timer', access: 'manage' },
  { method: 'GET', path: '/api/reminders', access: 'manage' },
  { method: 'POST', path: '/api/reminders/run', access: 'manage' },
  // Everyone's hours at once: the totals per person, all flexitime accounts and
  // what goes to payroll. One person's sheets and accounts are readable by that
  // person — which depends on the row: server/ownership.ts (assertMaySee).
  { method: 'GET', path: '/api/summary', access: 'manage' },
  { method: 'GET', path: '/api/flex/overview', access: 'manage' },
  { method: 'GET', path: '/api/export/profiles', access: 'manage' },
  { method: 'GET', path: '/api/export/timesheets.csv', access: 'manage' },
  { method: 'GET', path: '/api/export/flex.csv', access: 'manage' },
  // Expenses: recording one's own trips, drives and receipts and submitting
  // them is `edit` — whose items an editor may touch is server/expenses.ts
  // (own only, and only while no claim holds them). Deciding, paying out,
  // the payroll export, the rates and the settings are the office's; nobody
  // decides their own claim even with `manage` (mayDecide).
  { method: 'PUT', path: '/api/expenses/settings', access: 'manage' },
  { method: 'POST', path: '/api/expenses/rates', access: 'manage' },
  { method: 'POST', path: '/api/expenses/claims/:id/approve', access: 'manage' },
  { method: 'POST', path: '/api/expenses/claims/:id/reject', access: 'manage' },
  { method: 'POST', path: '/api/expenses/claims/:id/paid', access: 'manage' },
  { method: 'GET', path: '/api/expenses/export.csv', access: 'manage' },
  { method: 'GET', path: '/api/expenses/handover', access: 'manage' },
  // The AI-apps screen (server/mcp.ts): keeping your own keys is anyone's,
  // switching MCP on and seeing everyone's keys and calls is the admin's.
  ...MCP_ACCESS_RULES,
];

export const accessPolicy = compileAccessPolicy(ACCESS_RULES);
