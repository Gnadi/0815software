import { msg } from '../shared/i18n.js';
import type { JsonSchema, McpServerInfo, McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import type { CalendarDay, CalendarRow, LeaveBalance, MyOverview, Project } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route — and the routes themselves show a
 * person their own week, balance and calendar as they would on screen.
 * Listed in the README under "MCP tools".
 *
 * Reading only, for now. Never offered: submitting or approving a week,
 * approving leave, expenses — they are the person's or the manager's
 * decision, made here.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-11 Time & Absence',
  version: '0.1.0',
  instructions:
    'Working time, projects, leave and flexitime of the person whose key this is. Durations are minutes; leave is in days. ' +
    'time_my_week gives the current and last week, the running timer, flexitime and open tasks; leave_my_balance the leave days; ' +
    'leave_team_calendar who is away in a month; time_find_projects the projects time can be booked on.',
};

const LEAVE: JsonSchema = {
  type: 'object',
  properties: {
    year: { type: 'integer' },
    entitled: { type: 'number' },
    taken: { type: 'number' },
    pending: { type: 'number' },
    remaining: { type: 'number' },
  },
  required: ['year', 'entitled', 'taken', 'remaining'],
};

const leave = (b: LeaveBalance) => ({ year: b.year, entitled: b.entitled, taken: b.taken, pending: b.pending, remaining: b.remaining });

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'time_my_week',
    title: msg('My week'),
    description:
      'The calling person’s overview: minutes worked this week and last week with their timesheet status, the running timer, flexitime balance, leave balance, next absence and open tasks.',
    route: 'GET /api/my-overview',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        employee: { type: 'string' },
        today: { type: 'string' },
        this_week: { type: 'object', properties: { week_start: { type: 'string' }, minutes: { type: 'integer' }, status: { type: 'string' } } },
        last_week: { type: 'object', properties: { week_start: { type: 'string' }, minutes: { type: 'integer' }, status: { type: 'string' } } },
        timer_running: { type: 'boolean' },
        flex_minutes: { type: ['integer', 'null'] },
        leave: LEAVE,
        next_absence: { type: ['object', 'null'] },
        open_tasks: { type: 'integer' },
        overdue_tasks: { type: 'integer' },
      },
      required: ['employee', 'this_week', 'leave'],
    },
    example: {},
    result: (data) => {
      const d = data as MyOverview;
      return {
        employee: d.employee.name,
        today: d.today,
        this_week: d.week,
        last_week: d.last_week,
        timer_running: d.timer !== null,
        flex_minutes: d.flex?.balance ?? null,
        leave: leave(d.leave),
        next_absence: d.next_absence,
        open_tasks: d.tasks.open,
        overdue_tasks: d.tasks.overdue,
      };
    },
  },
  {
    name: 'time_find_projects',
    title: msg('Projects'),
    description: 'The projects time can be booked on, with client, whether billable by default, and budget in minutes. Archived projects only when asked.',
    route: 'GET /api/projects',
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        projects: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'integer' }, name: { type: 'string' }, client: { type: ['string', 'null'] }, billable: { type: 'boolean' }, active: { type: 'boolean' }, budget_minutes: { type: ['integer', 'null'] } },
          },
        },
      },
      required: ['projects'],
    },
    example: {},
    request: (args) => ({ query: { active: args.include_archived === true ? undefined : '1' } }),
    result: (data) => {
      const projects = (data as { projects: Project[] }).projects;
      return {
        projects: projects.map((p) => ({ id: p.id, name: p.name, client: p.client, billable: p.billable_default, active: p.active, budget_minutes: p.budget_minutes })),
      };
    },
  },
  {
    name: 'leave_my_balance',
    title: msg('My leave entitlement'),
    description: 'The calling person’s leave for a year in days: entitled, taken, pending approval and remaining.',
    route: 'GET /api/leave/balance',
    inputSchema: {
      type: 'object',
      properties: { year: { type: 'integer', minimum: 2000, maximum: 2100, description: 'Defaults to this year.' } },
      additionalProperties: false,
    },
    outputSchema: LEAVE as JsonSchema & { type: 'object' },
    example: {},
    request: (args) => ({ query: { year: args.year as number | undefined } }),
    result: (data) => leave(data as LeaveBalance),
  },
  {
    name: 'leave_team_calendar',
    title: msg('Absence calendar'),
    description: 'Who is away on which day of a month (colleagues are shown as "absent", without the kind of leave), with public holidays.',
    route: 'GET /api/leave/calendar',
    inputSchema: {
      type: 'object',
      properties: { month: { type: 'string', maxLength: 7, description: 'YYYY-MM; defaults to this month.' } },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        month: { type: 'string' },
        holidays: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, name: { type: 'string' } } } },
        absences: {
          type: 'array',
          items: { type: 'object', properties: { person: { type: 'string' }, date: { type: 'string' }, type: { type: 'string' }, status: { type: 'string' }, half_day: { type: 'boolean' } } },
        },
      },
      required: ['month', 'absences'],
    },
    example: {},
    request: (args) => ({ query: { month: args.month as string | undefined } }),
    result: (data) => {
      const d = data as { month: string; days: CalendarDay[]; rows: CalendarRow[] };
      return {
        month: d.month,
        holidays: d.days.filter((day) => day.holiday !== null).map((day) => ({ date: day.date, name: day.holiday! })),
        absences: d.rows.flatMap((r) => r.absences.map((a) => ({ person: r.employee_name, date: a.date, type: a.type, status: a.status, half_day: a.half }))),
      };
    },
  },
];
