import { msg } from '../shared/i18n.js';
import type { McpServerInfo, McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md) — the example domain's; replace it with yours.
 *
 * Each tool is an existing route, and its level is what server/access.ts says
 * about that route. A few task-shaped reading tools beat one per route; a
 * write tool (a route needing `edit`) only ever drafts, and the admin
 * switches each on by name. List every tool in the README under "MCP tools"
 * — test/mcp.test.ts holds the two to each other.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: '{{N}} {{TITLE}}',
  version: '0.1.0',
  instructions: 'Items with a status and an append-only history. Use items_find to list them and items_get for one with its history.',
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'items_find',
    title: msg('Search entries'),
    description: 'List the items, newest first, with their status. Archived items only when asked for.',
    route: 'GET /api/items',
    inputSchema: {
      type: 'object',
      properties: { archived: { type: 'boolean', description: 'Include archived items.' } },
      additionalProperties: false,
    },
    example: {},
    request: (args) => ({ query: { archived: args.archived === true ? 'true' : undefined } }),
    result: (data) => ({ items: (data as { items: unknown[] }).items.slice(0, 50) }),
  },
  {
    name: 'items_get',
    title: msg('Entry with its history'),
    description: 'One item with its full history of changes, by id from items_find.',
    route: 'GET /api/items/:id',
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
