import { msg } from '../shared/i18n.js';
import type { McpServerInfo, McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';

/**
 * What MOD-18 offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md): the calling person's agents and what they wrote.
 *
 * Read only. Starting a run or changing an agent stays on the screen, where
 * its person sees the cost and the schedule. Each tool is an existing route,
 * and what a person sees through it is what the route shows them — their own
 * agents, their own reports and the ones shared with them. List every tool in
 * the README under "MCP tools" — test/mcp.test.ts holds the two to each other.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-18 AI Agents',
  version: '0.1.0',
  instructions:
    'The calling person’s AI agents and the reports they wrote. agents_mine lists the agents with schedule, last run and cost; reports_latest returns the newest report whole; reports_find searches the archive and report_get reads one.',
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'agents_mine',
    title: msg('My agents'),
    description: 'The agents the calling person uses: title, schedule, next run, last run with its status, and cost this month in cents.',
    route: 'GET /api/executions',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    example: {},
    result: (data) => ({
      agents: (data as { executions: { id: number; agent_id: number; agent_title: string; schedule: unknown; paused: boolean; next_run_at: string | null; last_run: { id: number; status: string; created_at: string } | null; cost_this_month_cents: number }[] }).executions.map((e) => ({
        execution_id: e.id,
        agent_id: e.agent_id,
        title: e.agent_title,
        schedule: e.schedule,
        paused: e.paused,
        next_run_at: e.next_run_at,
        last_run: e.last_run ? { id: e.last_run.id, status: e.last_run.status, at: e.last_run.created_at } : null,
        cost_this_month_cents: e.cost_this_month_cents,
      })),
    }),
  },
  {
    name: 'reports_latest',
    title: msg('Latest report'),
    description: 'The newest report the calling person may read, with its full Markdown content — of one agent if agent_id is given. Null when there is none yet.',
    route: 'GET /api/reports/latest',
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'integer', minimum: 1, description: 'Only this agent’s reports (agent_id from agents_mine).' } },
      additionalProperties: false,
    },
    example: {},
    request: (args) => ({ query: { agent: args.agent_id === undefined ? undefined : String(args.agent_id) } }),
  },
  {
    name: 'reports_find',
    title: msg('Search reports'),
    description: 'Search the reports the calling person may read, newest first, by words in title or content. Returns titles and ids, not content — read one with report_get.',
    route: 'GET /api/reports',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', maxLength: 200, description: 'Words to look for.' },
        agent_id: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
    example: {},
    request: (args) => ({ query: { q: args.q as string | undefined, agent: args.agent_id === undefined ? undefined : String(args.agent_id), limit: '25' } }),
    result: (data) => {
      const d = data as { reports: { id: number; agent_id: number; agent_title: string; title: string; owner: string; created_at: string }[]; total: number };
      return { total: d.total, reports: d.reports.map(({ id, agent_id, agent_title, title, owner, created_at }) => ({ id, agent_id, agent_title, title, owner, created_at })) };
    },
  },
  {
    name: 'report_get',
    title: msg('Read a report'),
    description: 'One report with its full content, and what changed since the previous report of the same agent.',
    route: 'GET /api/reports/:id',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1 } },
      required: ['id'],
      additionalProperties: false,
    },
    example: { id: 1 },
    request: (args) => ({ params: { id: args.id as number } }),
  },
];
