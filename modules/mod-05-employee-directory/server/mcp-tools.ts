import { msg } from '../shared/i18n.js';
import { nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { EMPLOYEE_STATUSES, type EmployeeDetail, type EmployeeRow, type OrgNode } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * The directory only — work contact, role, manager. Private data
 * (`/api/employees/:id/private`), profile requests and the onboarding
 * checklist are never offered: an assistant answering "who does X" needs none
 * of it, and an answer travels further than a screen does (docs/PII-MAP.md).
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-05 Employee Directory',
  version: '0.1.0',
  instructions:
    'The company directory: who works here, their job title, department, work contact and manager. ' +
    'Find people with people_find (name, e-mail, job title), open one with people_get, and see the reporting lines with people_orgchart.',
};

const personRow = (e: EmployeeRow, origin: string) => ({
  id: e.id,
  name: e.name,
  email: e.email,
  job_title: e.job_title,
  department: e.department_name,
  manager: e.manager_name,
  phone: e.phone,
  location: e.location,
  status: e.status,
  direct_reports: e.direct_reports,
  open_in_module: `${origin}/`,
});

const PERSON_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    email: { type: 'string' },
    job_title: { type: 'string' },
    department: { type: 'string' },
    manager: { type: ['string', 'null'] },
    status: { type: 'string' },
  },
  required: ['id', 'name', 'email', 'job_title', 'department', 'status'],
};

interface ChartNode {
  id: number;
  name: string;
  job_title: string;
  department: string;
  reports: ChartNode[];
}

const chartNode = (n: OrgNode): ChartNode => ({
  id: n.id,
  name: n.name,
  job_title: n.job_title,
  department: n.department_name,
  reports: n.reports.map(chartNode),
});

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'people_find',
    title: msg('Search people'),
    description: 'Search the employee directory by name, e-mail or job title. Returns work contact, department and manager — no private data.',
    route: 'GET /api/employees',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Part of a name, e-mail address or job title.' },
        status: { type: 'string', enum: EMPLOYEE_STATUSES, description: 'Leave out for everyone; "active" for current staff only.' },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { people: { type: 'array', items: PERSON_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] } },
      required: ['people', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, status: args.status as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => {
      const d = data as { employees: EmployeeRow[]; total: number; limit: number; offset: number };
      return { people: d.employees.map((e) => personRow(e, origin)), total: d.total, next_cursor: nextCursor(d, d.total) };
    },
  },
  {
    name: 'people_get',
    title: msg('Look at a person'),
    description: 'One person from the directory: work contact, department, the manager chain up to the top, and direct reports.',
    route: 'GET /api/employees/:id',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'The id from people_find.' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { person: PERSON_ROW, manager_chain: { type: 'array' }, reports: { type: 'array' } },
      required: ['person', 'manager_chain', 'reports'],
    },
    // The demo data's first employee.
    example: { id: 1 },
    request: (args) => ({ params: { id: String(args.id) } }),
    result: (data, { origin }) => {
      const d = data as EmployeeDetail;
      // Not the onboarding flags: they say what IT and HR still owe a new
      // starter, which is the module's business, not a directory answer.
      return {
        person: { ...personRow(d, origin), start_date: d.start_date },
        manager_chain: d.manager_chain.map((p) => ({ id: p.id, name: p.name, job_title: p.job_title })),
        reports: d.reports.map((p) => ({ id: p.id, name: p.name, job_title: p.job_title, status: p.status })),
      };
    },
  },
  {
    name: 'people_orgchart',
    title: msg('Organization chart'),
    description: 'The reporting lines of everyone currently employed, as a tree from the top down: name, job title, department.',
    route: 'GET /api/orgchart',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { roots: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, reports: { type: 'array' } } } } },
      required: ['roots'],
    },
    example: {},
    request: () => ({}),
    result: (data) => ({ roots: (data as { roots: OrgNode[] }).roots.map(chartNode) }),
  },
];
