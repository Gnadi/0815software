import { msg } from '../shared/i18n.js';
import { money, MONEY_SCHEMA, nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { APPLICATION_STATUSES, type ApplicationDetail, type ApplicationRow, type Dashboard } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * Reading only: a status change, an approved amount or a tranche is a fact
 * the funding body will hold the company to, so it is entered in the screen.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-14 Subsidies & Funds',
  version: '0.1.0',
  instructions:
    'Funding programmes the company applies to, its applications (requested, approved, disbursed, remaining) and the reporting ' +
    'obligations that come with a grant. funding_deadlines lists what is overdue, at risk or coming up; funding_find searches ' +
    'applications; funding_get opens one with its tranches and obligations.',
};

const applicationRow = (a: ApplicationRow, origin: string) => ({
  id: a.id,
  ref: a.ref,
  title: a.title,
  program: a.program_name,
  funding_body: a.funding_body,
  status: a.status,
  requested: money(a.requested_amount_cents),
  // As it stands: approved less the reductions since.
  approved: a.granted_cents === null ? null : money(a.granted_cents),
  disbursed: money(a.disbursed_cents),
  remaining: a.remaining_cents === null ? null : money(a.remaining_cents),
  owed_back: money(a.repayable_cents),
  submission_date: a.submission_date,
  open_in_module: `${origin}/`,
});

const APPLICATION_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    ref: { type: 'string' },
    title: { type: 'string' },
    program: { type: 'string' },
    status: { type: 'string' },
    requested: MONEY_SCHEMA,
    disbursed: MONEY_SCHEMA,
  },
  required: ['id', 'ref', 'title', 'program', 'status', 'requested', 'disbursed'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'funding_find',
    title: msg('Search funding applications'),
    description: 'Search funding applications by reference, title or programme, optionally by status. Returns requested, approved, disbursed and remaining amounts.',
    route: 'GET /api/applications',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Application reference, part of its title, or the programme name.' },
        status: { type: 'string', enum: APPLICATION_STATUSES },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { applications: { type: 'array', items: APPLICATION_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] } },
      required: ['applications', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, status: args.status as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => {
      const d = data as { applications: ApplicationRow[]; total: number; limit: number; offset: number };
      return { applications: d.applications.map((a) => applicationRow(a, origin)), total: d.total, next_cursor: nextCursor(d, d.total) };
    },
  },
  {
    name: 'funding_get',
    title: msg('Look at a funding application'),
    description: 'One funding application: amounts, the tranches paid out so far, reductions of the grant and repayments, and the reporting obligations with their due dates and state.',
    route: 'GET /api/applications/:id',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'The id from funding_find.' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { application: APPLICATION_ROW, tranches: { type: 'array' }, obligations: { type: 'array' } },
      required: ['application', 'tranches', 'obligations'],
    },
    // The demo data's first application.
    example: { id: 1 },
    request: (args) => ({ params: { id: String(args.id) } }),
    result: (data, { origin }) => {
      const d = data as ApplicationDetail;
      return {
        application: { ...applicationRow(d, origin), eligible_costs: money(d.eligible_costs_cents), funding_cap: money(d.funding_cap_cents), reference: d.reference, notes: d.notes },
        corrections: d.corrections
          .filter((c) => !c.cancelled && (c.kind === 'reduction' || c.kind === 'repayment'))
          .map((c) => ({ kind: c.kind, amount: money(c.amount_cents), effective_on: c.effective_on, reason: c.reason })),
        tranches: d.tranches.filter((t) => !t.cancelled).map((t) => ({ disbursed_on: t.disbursed_on, amount: money(t.amount_cents), reference: t.reference })),
        obligations: d.obligations.map((o) => ({ title: o.title, due_date: o.due_date, state: o.state, done_at: o.done_at })),
      };
    },
  },
  {
    name: 'funding_deadlines',
    title: msg('Funding deadlines'),
    description: 'Every deadline still ahead or missed: programme application deadlines and the reporting obligations of granted applications, each overdue, at risk or upcoming. Also the portfolio totals.',
    route: 'GET /api/dashboard',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        deadlines: {
          type: 'array',
          items: { type: 'object', properties: { kind: { type: 'string' }, title: { type: 'string' }, due_date: { type: 'string' }, state: { type: 'string' } }, required: ['kind', 'title', 'due_date', 'state'] },
        },
        counts: { type: 'object' },
        portfolio: { type: 'object' },
      },
      required: ['deadlines', 'counts', 'portfolio'],
    },
    example: {},
    request: () => ({}),
    result: (data) => {
      const d = data as Dashboard;
      // One list, soonest first: the question is "what is due", not "of which kind".
      const deadlines = [
        ...d.program_deadlines.map((p) => ({ kind: 'program_deadline', title: p.program_name, funding_body: p.funding_body, due_date: p.due_date, state: p.state })),
        ...d.obligation_deadlines.map((o) => ({
          kind: 'obligation',
          title: o.title,
          application: `${o.application_ref} ${o.application_title}`,
          application_id: o.application_id,
          program: o.program_name,
          due_date: o.due_date,
          state: o.state,
        })),
      ].sort((a, b) => a.due_date.localeCompare(b.due_date));
      const p = d.portfolio;
      return {
        deadlines,
        counts: d.totals,
        portfolio: {
          requested: money(p.requested_cents),
          approved: money(p.approved_cents),
          disbursed: money(p.disbursed_cents),
          remaining: money(p.remaining_cents),
          owed_back: money(p.repayable_cents),
          applications_by_status: p.counts_by_status,
        },
      };
    },
  },
];
