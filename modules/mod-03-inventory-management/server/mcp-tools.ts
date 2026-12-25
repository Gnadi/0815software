import { msg } from '../shared/i18n.js';
import { nextCursor, PAGE_PROPERTIES, pageQuery, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools" — the copy-in suite holds the two to each other.
 *
 * Reading only: bookings, transfers and receipts change the ledger and stay
 * in the screen.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-03 Inventory Management',
  version: '0.1.0',
  instructions:
    'Stock levels of products per warehouse, what is reserved for orders, what is low, and the movement ledger. ' +
    'Find a product with stock_find (by SKU or name) and use its id with stock_check or stock_movements. ' +
    'Quantities are in the product unit; available = on hand minus reserved.',
};

interface StockRow {
  id: number;
  sku: string;
  name: string;
  unit: string;
  reorder_point: number;
  total: number;
  reserved: number;
  available: number;
  low: boolean;
}

const stockRow = (r: StockRow) => ({
  id: r.id,
  sku: r.sku,
  name: r.name,
  unit: r.unit,
  on_hand: r.total,
  reserved: r.reserved,
  available: r.available,
  reorder_point: r.reorder_point,
  low: r.low,
});

const STOCK_LIST = {
  type: 'object',
  properties: {
    products: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          sku: { type: 'string' },
          name: { type: 'string' },
          unit: { type: 'string' },
          on_hand: { type: 'number' },
          reserved: { type: 'number' },
          available: { type: 'number' },
          reorder_point: { type: 'number' },
          low: { type: 'boolean' },
        },
        required: ['id', 'sku', 'name', 'on_hand', 'available', 'low'],
      },
    },
    total: { type: 'integer' },
    next_cursor: { type: ['string', 'null'] },
    open_in_module: { type: 'string' },
  },
  required: ['products', 'total', 'next_cursor'],
} as const;

const stockList = (data: unknown, origin: string) => {
  const d = data as { rows: StockRow[]; total: number; limit: number; offset: number };
  return { products: d.rows.map(stockRow), total: d.total, next_cursor: nextCursor(d, d.total), open_in_module: `${origin}/` };
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'stock_find',
    title: msg('Search stock'),
    description:
      'Search products by SKU or name and get their stock: on hand over all warehouses, reserved for orders, available, and whether it is at or below the reorder point.',
    route: 'GET /api/stock',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Part of a SKU or product name. Leave out for all products.' },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: STOCK_LIST,
    example: { query: 'a' },
    roles: ['search'],
    request: (args) => ({ query: { search: args.query as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => stockList(data, origin),
  },
  {
    name: 'stock_low',
    title: msg('Stock below the reorder point'),
    description: 'Products at or below their reorder point — what needs to be ordered. Same fields as stock_find.',
    route: 'GET /api/stock',
    inputSchema: { type: 'object', properties: { ...PAGE_PROPERTIES }, additionalProperties: false },
    outputSchema: STOCK_LIST,
    example: {},
    request: (args) => ({ query: { low: 1, ...pageQuery(args) } }),
    result: (data, { origin }) => stockList(data, origin),
  },
  {
    name: 'stock_check',
    title: msg('Stock by warehouse'),
    description: 'One product with its stock in each warehouse. Needs the product id from stock_find.',
    route: 'GET /api/products/:id',
    inputSchema: {
      type: 'object',
      properties: { product_id: { type: 'integer', minimum: 1, description: 'The id from stock_find.' } },
      required: ['product_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        product: { type: 'object', properties: { id: { type: 'integer' }, sku: { type: 'string' }, name: { type: 'string' }, unit: { type: 'string' } } },
        warehouses: {
          type: 'array',
          items: { type: 'object', properties: { code: { type: 'string' }, name: { type: 'string' }, on_hand: { type: 'number' } } },
        },
      },
      required: ['product', 'warehouses'],
    },
    example: { product_id: 1 },
    request: (args) => ({ params: { id: args.product_id as number } }),
    result: (data) => {
      const d = data as {
        product: { id: number; sku: string; name: string; unit: string; reorder_point: number };
        stock: { code: string; name: string; level: number }[];
      };
      return {
        product: { id: d.product.id, sku: d.product.sku, name: d.product.name, unit: d.product.unit, reorder_point: d.product.reorder_point },
        warehouses: d.stock.map((s) => ({ code: s.code, name: s.name, on_hand: s.level })),
      };
    },
  },
  {
    name: 'stock_movements',
    title: msg('Stock movements'),
    description:
      'The ledger of one product, newest first: receipts, issues, transfers and adjustments with warehouse, signed quantity, reference and date.',
    route: 'GET /api/products/:id/movements',
    inputSchema: {
      type: 'object',
      properties: { product_id: { type: 'integer', minimum: 1, description: 'The id from stock_find.' }, ...PAGE_PROPERTIES },
      required: ['product_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        movements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              warehouse: { type: 'string' },
              quantity: { type: 'number' },
              reference: { type: ['string', 'null'] },
              created_at: { type: 'string' },
            },
          },
        },
        total: { type: 'integer' },
        next_cursor: { type: ['string', 'null'] },
      },
      required: ['movements', 'total', 'next_cursor'],
    },
    example: { product_id: 1, limit: 5 },
    request: (args) => ({ params: { id: args.product_id as number }, query: pageQuery(args) }),
    result: (data) => {
      const d = data as {
        movements: { type: string; warehouse_code: string; quantity: number; reference: string | null; created_at: string }[];
        total: number;
        limit: number;
        offset: number;
      };
      return {
        movements: d.movements.map((m) => ({ type: m.type, warehouse: m.warehouse_code, quantity: m.quantity, reference: m.reference, created_at: m.created_at })),
        total: d.total,
        next_cursor: nextCursor(d, d.total),
      };
    },
  },
];
