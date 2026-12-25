import { msg } from '../shared/i18n.js';
import { money, MONEY_SCHEMA, nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { PO_STATUSES, type PoDetail, type PoRow } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * Reading only: submitting, approving, ordering and receiving are decisions
 * with money behind them and stay in the screen.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-06 Procurement Tracker',
  version: '0.1.0',
  instructions:
    'Purchase orders to suppliers: status (draft, submitted, approved, ordered, closed), which approval tiers are still open, ' +
    'and what has arrived. Find orders with purchasing_find (by number or supplier), open one by its id with purchasing_get.',
};

const poRow = (p: PoRow, origin: string) => ({
  id: p.id,
  number: p.number,
  supplier: p.supplier_name,
  status: p.status,
  total: money(p.total_cents),
  approvals_open: p.required_tiers.filter((t) => !p.approved_tiers.includes(t)),
  created_at: p.created_at,
  ordered_at: p.ordered_at,
  open_in_module: `${origin}/`,
});

const PO_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    number: { type: 'string' },
    supplier: { type: 'string' },
    status: { type: 'string' },
    total: MONEY_SCHEMA,
    approvals_open: { type: 'array', items: { type: 'integer' } },
  },
  required: ['id', 'number', 'supplier', 'status', 'total'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'purchasing_find',
    title: msg('Search purchase orders'),
    description: 'Search purchase orders by number or supplier name, optionally by status. Returns total, status and the approval tiers still open.',
    route: 'GET /api/pos',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'PO number (e.g. "PO-2026-0001") or part of the supplier name.' },
        status: { type: 'string', enum: PO_STATUSES },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { orders: { type: 'array', items: PO_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] } },
      required: ['orders', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, status: args.status as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => {
      const d = data as { pos: PoRow[]; total: number; limit: number; offset: number };
      return { orders: d.pos.map((p) => poRow(p, origin)), total: d.total, next_cursor: nextCursor(d, d.total) };
    },
  },
  {
    name: 'purchasing_get',
    title: msg('Look at a purchase order'),
    description: 'One purchase order with its lines, the approval history, and goods received so far (what arrived, valued at the PO prices).',
    route: 'GET /api/pos/:id',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'The id from purchasing_find.' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        order: PO_ROW,
        lines: { type: 'array', items: { type: 'object', properties: { description: { type: 'string' }, quantity: { type: 'number' }, received: { type: 'number' } } } },
        approvals: { type: 'array' },
        received: MONEY_SCHEMA,
        receipt_status: { type: 'string' },
      },
      required: ['order', 'lines', 'approvals', 'received', 'receipt_status'],
    },
    // The demo data's first purchase order.
    example: { id: 1 },
    request: (args) => ({ params: { id: String(args.id) } }),
    result: (data, { origin }) => {
      const d = data as PoDetail;
      return {
        order: poRow(d, origin),
        note: d.note,
        next_tier: d.next_tier,
        lines: d.lines.map((l) => ({
          position: l.position,
          description: l.description,
          sku: l.sku,
          quantity: l.quantity,
          unit: l.unit,
          unit_price: money(l.unit_price_cents),
          net: money(l.net_cents),
          received: l.received_quantity,
        })),
        // Only the approvals that count now: a rejected round is history.
        approvals: d.approvals.filter((a) => !a.voided).map((a) => ({ tier: a.tier, tier_label: a.tier_label, decision: a.decision, by: a.approver, at: a.created_at })),
        received: money(d.received_cents),
        receipt_status: d.receipt_status,
        receipts: d.receipts.map((r) => ({ number: r.number, received_on: r.received_on, kind: r.kind })),
      };
    },
  },
];
