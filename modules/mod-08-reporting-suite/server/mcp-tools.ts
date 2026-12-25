import { msg } from '../shared/i18n.js';
import { nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import type { QueryResult, Report } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * Saved reports only: an assistant runs what a person wrote and the query
 * policy already accepted. Ad-hoc SQL (`/api/preview`) is not offered — a
 * model composing queries against the company's data is the report author's
 * job, under `manage`, and no tool may need that.
 */

/**
 * Rows an assistant gets from one run. The module's own cap (10 000) is for a
 * download; a model reading that many rows is slower, costlier and no more
 * right. Past this the answer says so and points at the screen.
 */
export const MCP_RUN_ROWS = 200;

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-08 Reporting Suite',
  version: '0.1.0',
  instructions:
    'Saved reports over the company\'s reporting views (revenue, orders, stock …). Find one with reports_list — it names each ' +
    'report\'s parameters — then run it with reports_run. Results are capped; for the whole table open the report in the module.',
};

const reportRow = (r: Report) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  params: r.params.map((p) => ({
    name: p.name,
    label: p.label,
    type: p.type,
    required: p.required,
    default: p.default,
    ...(p.choices.length > 0 ? { choices: p.choices } : {}),
  })),
});

const REPORT_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    description: { type: ['string', 'null'] },
    params: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' }, required: { type: 'boolean' } } } },
  },
  required: ['id', 'name', 'params'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'reports_list',
    title: msg('Search reports'),
    description: 'List or search the saved reports by name or description. Each comes with the parameters it takes (name, type, required, default, choices).',
    route: 'GET /api/reports',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Part of a report name or description; leave out for all.' },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { reports: { type: 'array', items: REPORT_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] } },
      required: ['reports', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, ...pageQuery(args) } }),
    result: (data) => {
      const d = data as { reports: Report[]; total: number; limit: number; offset: number };
      return { reports: d.reports.map(reportRow), total: d.total, next_cursor: nextCursor(d, d.total) };
    },
  },
  {
    name: 'reports_run',
    title: msg('Run a report'),
    description:
      `Run one saved report with values for its parameters (as strings; dates as YYYY-MM-DD or a relative date like "start_of_month"). ` +
      `Returns the columns and at most ${MCP_RUN_ROWS} rows; "truncated" says when there were more. Amounts ending in _cents are integer cents.`,
    route: 'POST /api/reports/:id/run',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1, description: 'The id from reports_list.' },
        params: { type: 'object', description: 'Parameter values by name, each a string. Leave out to use the defaults.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        columns: { type: 'array', items: { type: 'string' } },
        rows: { type: 'array', items: { type: 'object' } },
        row_count: { type: 'integer' },
        truncated: { type: 'boolean' },
      },
      required: ['columns', 'rows', 'row_count', 'truncated'],
    },
    // The demo data's first report, "Revenue by month": no parameters.
    example: { id: 1 },
    request: (args) => ({ params: { id: String(args.id) }, body: { params: args.params ?? {} } }),
    result: (data, { origin }) => {
      const d = data as QueryResult;
      return {
        columns: d.columns,
        rows: d.rows.slice(0, MCP_RUN_ROWS),
        row_count: Math.min(d.rows.length, MCP_RUN_ROWS),
        truncated: d.truncated || d.rows.length > MCP_RUN_ROWS,
        open_in_module: `${origin}/`,
      };
    },
  },
];
