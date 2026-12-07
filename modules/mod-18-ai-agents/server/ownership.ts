import type { AccessLevel } from '@0815software/platform-clients';
import type { Agent, Report } from '../shared/types.js';

/**
 * The rules that depend on the row, beside the policy in server/access.ts
 * (which only knows routes and levels). Each is one named function, so a
 * route cannot invent its own variant.
 */

/** Own agents, the published catalogue, and — for `manage` — all of them. */
export function maySeeAgent(agent: Agent, actor: string, level: AccessLevel): boolean {
  return agent.owner === actor || (agent.visibility === 'published' && agent.withdrawn === null) || level === 'manage';
}

/** Its owner changes an agent, or `manage`. A user of a published agent adopts versions, never edits. */
export function mayChangeAgent(agent: Agent, actor: string, level: AccessLevel): boolean {
  return agent.owner === actor || level === 'manage';
}

/**
 * A report shows what its owner was allowed to see in the run, so who else
 * sees it is the owner's choice: nobody, named people, or everyone with
 * `view`. Not `manage` by default — an admin of the agents module is not
 * thereby entitled to every person's results.
 */
export function maySeeReport(report: Report, actor: string): boolean {
  return report.owner === actor || report.visibility === 'all' || (report.visibility === 'people' && report.shared_with.includes(actor));
}

/** Its owner deletes a report, or `manage` (with audit) — without reading it. */
export function mayDeleteReport(report: Report, actor: string, level: AccessLevel): boolean {
  return report.owner === actor || level === 'manage';
}
