import { msg } from '../shared/i18n.js';
import { money, MONEY_SCHEMA, nextCursor, PAGE_PROPERTIES, pageQuery, type JsonSchema, type McpServerInfo, type McpTool } from './mcp.js';
import { MODULE_SLUG } from './access.js';
import { STATUSES, type CreditNote, type DunningRow, type InvoiceDetail, type InvoiceLine, type InvoiceRow, type Ledger, type Payment } from '../shared/types.js';

/**
 * What this module offers AI assistants over MCP (server/mcp.ts,
 * docs/MCP-CONTRACT.md). Each tool is an existing route; its level is what
 * `server/access.ts` says about that route. Listed in the README under
 * "MCP tools".
 *
 * Reading only, for now. Never offered: finalizing, cancelling, credit notes,
 * dunning notices, payments and payment runs, exports — they have legal or
 * outside effect, and a person does them here.
 */

export const MCP_SERVER: McpServerInfo = {
  name: MODULE_SLUG,
  title: 'MOD-04 Invoice & Billing',
  version: '0.1.0',
  instructions:
    'Outgoing invoices, what customers owe, and what is overdue. Amounts come as cents plus display text; never recompute them. ' +
    'Find a customer with billing_find_customers to get its id for billing_customer_ledger; find invoices with billing_find_invoices ' +
    'and open one with billing_get_invoice. billing_overdue lists overdue invoices with their reminder level.',
};

const invoiceRow = (r: InvoiceRow, origin: string) => ({
  id: r.id,
  number: r.number,
  customer: r.customer_name,
  customer_id: r.customer_id,
  status: r.status,
  payment_status: r.payment_status,
  issue_date: r.issue_date,
  due_date: r.due_date,
  overdue: r.overdue,
  gross: money(r.gross_cents),
  open: money(r.open_cents),
  open_in_module: `${origin}/`,
});

const INVOICE_ROW: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    number: { type: ['string', 'null'] },
    customer: { type: 'string' },
    customer_id: { type: 'integer' },
    status: { type: 'string' },
    payment_status: { type: 'string' },
    issue_date: { type: ['string', 'null'] },
    due_date: { type: ['string', 'null'] },
    overdue: { type: 'boolean' },
    gross: MONEY_SCHEMA,
    open: MONEY_SCHEMA,
  },
  required: ['id', 'customer', 'status', 'gross', 'open'],
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'billing_find_customers',
    title: msg('Search customers'),
    description: 'Search billing customers by name, email or VAT id. Returns id, name, contact data and how many invoices each has.',
    route: 'GET /api/customers',
    roles: ['search'],
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: 100, description: 'Part of the name, email or VAT id.' } },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        customers: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'integer' }, name: { type: 'string' }, email: { type: ['string', 'null'] }, vat_id: { type: ['string', 'null'] }, invoice_count: { type: 'integer' } },
          },
        },
        more: { type: 'boolean' },
      },
      required: ['customers'],
    },
    example: {},
    request: (args) => ({ query: { search: args.query as string | undefined } }),
    result: (data) => {
      const all = (data as { customers: { id: number; name: string; email: string | null; vat_id: string | null; invoice_count: number }[] }).customers;
      return {
        customers: all.slice(0, 50).map((c) => ({ id: c.id, name: c.name, email: c.email, vat_id: c.vat_id, invoice_count: c.invoice_count })),
        more: all.length > 50,
      };
    },
  },
  {
    name: 'billing_find_invoices',
    title: msg('Search invoices'),
    description:
      'Search outgoing invoices by number or customer name, optionally only one status (draft, sent, paid, cancelled) or only overdue ones. Newest first, with gross and open amount.',
    route: 'GET /api/invoices',
    roles: ['search', 'customer'],
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Invoice number or part of the customer name.' },
        status: { type: 'string', enum: STATUSES, description: 'Only invoices in this status.' },
        overdue_only: { type: 'boolean', description: 'Only invoices past their due date and not fully paid.' },
        ...PAGE_PROPERTIES,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { invoices: { type: 'array', items: INVOICE_ROW }, total: { type: 'integer' }, next_cursor: { type: ['string', 'null'] }, today: { type: 'string' } },
      required: ['invoices', 'total', 'next_cursor'],
    },
    example: { status: 'sent' },
    request: (args) => ({
      query: { search: args.query as string | undefined, status: args.status as string | undefined, overdue: args.overdue_only === true ? '1' : undefined, ...pageQuery(args) },
    }),
    result: (data, { origin }) => {
      const d = data as { invoices: InvoiceRow[]; total: number; limit: number; offset: number; today: string };
      return { invoices: d.invoices.map((r) => invoiceRow(r, origin)), total: d.total, next_cursor: nextCursor(d, d.total), today: d.today };
    },
  },
  {
    name: 'billing_get_invoice',
    title: msg('Look at an invoice'),
    description: 'One invoice with its lines, VAT breakdown, payments and credit notes. Needs the id from billing_find_invoices.',
    route: 'GET /api/invoices/:id',
    inputSchema: {
      type: 'object',
      properties: { invoice_id: { type: 'integer', minimum: 1, description: 'The id from billing_find_invoices.' } },
      required: ['invoice_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        invoice: INVOICE_ROW,
        lines: { type: 'array', items: { type: 'object', properties: { description: { type: 'string' }, quantity: { type: 'number' }, net: MONEY_SCHEMA, vat_rate: { type: 'number' } } } },
        payments: { type: 'array', items: { type: 'object', properties: { date: { type: ['string', 'null'] }, amount: MONEY_SCHEMA } } },
        credit_notes: { type: 'array', items: { type: 'object', properties: { number: { type: ['string', 'null'] }, amount: MONEY_SCHEMA } } },
        note: { type: ['string', 'null'] },
      },
      required: ['invoice', 'lines', 'payments', 'credit_notes'],
    },
    example: { invoice_id: 1 },
    request: (args) => ({ params: { id: args.invoice_id as number } }),
    result: (data, { origin }) => {
      const d = data as InvoiceDetail & { lines: InvoiceLine[]; payments: Payment[]; credit_notes: CreditNote[] };
      return {
        invoice: invoiceRow(d, origin),
        lines: d.lines.map((l) => ({ description: l.description, quantity: l.quantity, net: money(l.net_cents), vat_rate: l.vat_rate })),
        payments: d.payments.map((p) => ({ date: p.date, amount: money(p.amount_cents) })),
        credit_notes: d.credit_notes.map((c) => ({ number: c.number, amount: money(c.gross_cents) })),
        note: d.note,
      };
    },
  },
  {
    name: 'billing_overdue',
    title: msg('Overdue invoices'),
    description:
      'Every overdue invoice with days overdue, the open amount, which reminders were sent and which reminder level is due next and when. Read-only: sending reminders stays with a person.',
    route: 'GET /api/dunning',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        overdue: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              invoice_id: { type: 'integer' },
              number: { type: 'string' },
              customer: { type: 'string' },
              due_date: { type: 'string' },
              days_overdue: { type: 'integer' },
              open: MONEY_SCHEMA,
              reminders_sent: { type: 'integer' },
              next_level: { type: ['string', 'null'] },
              next_on: { type: ['string', 'null'] },
              due_now: { type: 'boolean' },
            },
          },
        },
      },
      required: ['overdue'],
    },
    example: {},
    result: (data) => ({
      overdue: (data as { rows: DunningRow[] }).rows.map((r) => ({
        invoice_id: r.invoice_id,
        number: r.number,
        customer: r.customer_name,
        due_date: r.due_date,
        days_overdue: r.days_overdue,
        open: money(r.open_cents),
        reminders_sent: r.notices.length,
        next_level: r.next_level_name,
        next_on: r.next_on,
        due_now: r.due_now,
      })),
    }),
  },
  {
    name: 'billing_customer_ledger',
    title: msg('Customer account'),
    description:
      'The account of one customer: every invoice, cancellation, credit note and payment in date order with the running balance, and the totals invoiced, credited, paid and still owed.',
    route: 'GET /api/customers/:id/ledger',
    inputSchema: {
      type: 'object',
      properties: { customer_id: { type: 'integer', minimum: 1, description: 'The id from billing_find_customers.' } },
      required: ['customer_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        customer: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
        entries: {
          type: 'array',
          items: { type: 'object', properties: { date: { type: 'string' }, type: { type: 'string' }, number: { type: 'string' }, amount: MONEY_SCHEMA, balance: MONEY_SCHEMA } },
        },
        invoiced: MONEY_SCHEMA,
        credited: MONEY_SCHEMA,
        paid: MONEY_SCHEMA,
        balance: MONEY_SCHEMA,
      },
      required: ['customer', 'entries', 'balance'],
    },
    example: { customer_id: 1 },
    request: (args) => ({ params: { id: args.customer_id as number } }),
    result: (data) => {
      const d = data as Ledger;
      return {
        customer: { id: d.customer.id, name: d.customer.name },
        entries: d.entries.slice(-100).map((e) => ({ date: e.date, type: e.type, number: e.number, amount: money(e.amount_cents), balance: money(e.balance_cents) })),
        invoiced: money(d.invoiced_cents),
        credited: money(d.credited_cents),
        paid: money(d.paid_cents),
        balance: money(d.balance_cents),
      };
    },
  },
];
