import { msg } from '../shared/i18n.js';
import { money, MONEY_SCHEMA, nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { STATUSES, type OfferDetail, type OfferRow } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools".
 *
 * Reading only, for now. Never offered: sending, accepting, rejecting,
 * withdrawing — they reach the customer or bind the company. The public
 * link token of an offer is never returned: it opens the offer to anyone.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-13 Offers',
  version: '0.1.0',
  instructions:
    'Quotes to customers: draft, sent, accepted, rejected, withdrawn or superseded by a revision. Amounts come as cents plus display text. ' +
    'Find offers with offers_find, open one with offers_get for its lines, terms and history.',
};

const offerRow = (r: OfferRow, origin: string) => ({
  id: r.id,
  number: r.number,
  title: r.title,
  customer: r.customer_name,
  customer_id: r.customer_id,
  status: r.status,
  valid_until: r.valid_until,
  expired: r.expired,
  sent_at: r.sent_at,
  net: money(r.net_cents),
  gross: money(r.gross_cents),
  open_in_module: `${origin}/`,
});

const OFFER_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    number: { type: ['string', 'null'] },
    title: { type: 'string' },
    customer: { type: 'string' },
    status: { type: 'string' },
    valid_until: { type: ['string', 'null'] },
    expired: { type: 'boolean' },
    net: MONEY_SCHEMA,
    gross: MONEY_SCHEMA,
  },
  required: ['id', 'title', 'customer', 'status', 'gross'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'offers_find',
    title: msg('Search offers'),
    description: 'Search offers by number, title or customer name, optionally only one status. Newest first, with validity and totals.',
    route: 'GET /api/offers',
    roles: ['search', 'customer'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Offer number, part of the title or customer name.' },
        status: { type: 'string', enum: STATUSES, description: 'Only offers in this status.' },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { offers: { type: 'array', items: OFFER_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] }, today: { type: 'string' } },
      required: ['offers', 'total', 'next_cursor'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined, status: args.status as string | undefined, ...pageQuery(args) } }),
    result: (data, { origin }) => {
      const d = data as { offers: OfferRow[]; total: number; limit: number; offset: number; today: string };
      return { offers: d.offers.map((r) => offerRow(r, origin)), total: d.total, next_cursor: nextCursor(d, d.total), today: d.today };
    },
  },
  {
    name: 'offers_get',
    title: msg('Look at an offer'),
    description: 'One offer with its lines, discount, intro and terms, the revision it replaces or that replaced it, and its history (created, sent, accepted…).',
    route: 'GET /api/offers/:id',
    inputSchema: {
      type: 'object',
      properties: { offer_id: { type: 'integer', minimum: 1, description: 'The id from offers_find.' } },
      required: ['offer_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        offer: OFFER_ROW,
        lines: {
          type: 'array',
          items: { type: 'object', properties: { description: { type: 'string' }, quantity: { type: 'number' }, unit_price: MONEY_SCHEMA, discount_percent: { type: 'number' }, net: MONEY_SCHEMA, vat_rate: { type: 'number' } } },
        },
        discount: MONEY_SCHEMA,
        intro: { type: ['string', 'null'] },
        terms: { type: ['string', 'null'] },
        supersedes: { type: ['string', 'null'] },
        superseded_by: { type: ['string', 'null'] },
        history: { type: 'array', items: { type: 'object', properties: { event: { type: 'string' }, actor: { type: 'string' }, at: { type: 'string' } } } },
      },
      required: ['offer', 'lines', 'history'],
    },
    example: { offer_id: 1 },
    request: (args) => ({ params: { id: args.offer_id as number } }),
    result: (data, { origin }) => {
      const d = data as OfferDetail;
      return {
        offer: offerRow(d, origin),
        lines: d.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unit_price: money(l.unit_price_cents),
          discount_percent: l.discount_percent,
          net: money(l.net_cents),
          vat_rate: l.vat_rate,
        })),
        discount: money(d.discount_cents),
        intro: d.intro,
        terms: d.terms,
        supersedes: d.supersedes_number,
        superseded_by: d.superseded_by_number,
        history: d.events.map((e) => ({ event: e.event, actor: e.actor, at: e.created_at })),
      };
    },
  },
];
