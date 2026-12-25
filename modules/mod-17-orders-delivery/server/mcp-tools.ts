import { msg } from '../shared/i18n.js';
import { money, MONEY_SCHEMA, nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { ORDER_STATUSES, type OrderDetail, type OrderRow } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * Reading only: confirming, delivering and cancelling an order move goods and
 * book stock in MOD-03, so they stay in the screen.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-17 Orders & Delivery',
  version: '0.1.0',
  instructions:
    'Customer orders (order confirmations "AB-…") and their delivery notes ("LS-…"): what was ordered, what has been delivered, ' +
    'what is still open. Find orders with orders_find (by number, customer or customer reference), open one by its id with orders_get.',
};

const orderRow = (o: OrderRow, origin: string) => ({
  id: o.id,
  number: o.number,
  status: o.status,
  order_date: o.order_date,
  customer: o.customer_name,
  customer_reference: o.customer_reference,
  source_reference: o.source_reference,
  net: money(o.totals.net_cents),
  gross: money(o.totals.gross_cents),
  delivery_notes: o.delivery_note_count,
  open_in_module: `${origin}/`,
});

const ORDER_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    number: { type: 'string' },
    status: { type: 'string' },
    order_date: { type: 'string' },
    customer: { type: 'string' },
    net: MONEY_SCHEMA,
    gross: MONEY_SCHEMA,
    delivery_notes: { type: 'integer' },
  },
  required: ['id', 'number', 'status', 'customer', 'net', 'gross'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'orders_find',
    title: msg('Search orders'),
    description: 'Search customer orders by order number, customer name or the customer\'s own reference, optionally by status. Returns totals and how many deliveries there were.',
    route: 'GET /api/orders',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Order number (e.g. "AB-2026-0001"), part of the customer name, or the customer reference.' },
        status: { type: 'string', enum: ORDER_STATUSES },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { orders: { type: 'array', items: ORDER_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] } },
      required: ['orders', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, status: args.status as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => {
      const d = data as { orders: OrderRow[]; total: number; limit: number; offset: number };
      return { orders: d.orders.map((o) => orderRow(o, origin)), total: d.total, next_cursor: nextCursor(d, d.total) };
    },
  },
  {
    name: 'orders_get',
    title: msg('Look at an order'),
    description: 'One customer order with its lines (ordered, delivered, still open), its delivery notes and the stock reservation status.',
    route: 'GET /api/orders/:id',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', minimum: 1, description: 'The id from orders_find.' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        order: ORDER_ROW,
        lines: {
          type: 'array',
          items: { type: 'object', properties: { description: { type: 'string' }, quantity: { type: 'number' }, delivered: { type: 'number' }, remaining: { type: 'number' } } },
        },
        delivery_notes: { type: 'array' },
      },
      required: ['order', 'lines', 'delivery_notes'],
    },
    // The demo data's first order.
    example: { id: 1 },
    request: (args) => ({ params: { id: String(args.id) } }),
    result: (data, { origin }) => {
      const d = data as OrderDetail;
      return {
        // The customer as frozen on the order: name and contact only — the
        // address and VAT id are for the paperwork, not for a question.
        order: orderRow(d, origin),
        contact_person: d.customer.contact_person,
        note: d.note,
        vat: money(d.totals.vat_cents),
        cancelled_at: d.cancelled_at,
        cancel_reason: d.cancel_reason,
        lines: d.lines.map((l) => ({
          position: l.position,
          description: l.description,
          sku: l.sku,
          quantity: l.quantity,
          unit_price: money(l.unit_price_cents),
          discount_percent: l.discount_percent,
          net: money(l.net_cents),
          delivered: l.delivered_quantity,
          remaining: l.remaining_quantity,
        })),
        delivery_notes: d.delivery_notes.map((n) => ({
          number: n.number,
          delivered_on: n.delivered_on,
          invoiced: n.invoiced_at !== null,
          invoice_reference: n.invoice_reference,
          stock_status: n.stock_status,
          cancelled: n.cancelled_at !== null,
          lines: n.lines.map((x) => ({ position: x.position, description: x.description, quantity: x.quantity })),
        })),
        reservation: d.reservation ? { status: d.reservation.status, note: d.reservation.note } : null,
      };
    },
  },
];
