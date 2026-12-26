/**
 * What can start an agent (schedule kind `event`): a module's own audit
 * record, forwarded by PS-07 to PS-02 as `audit.<module id>.<action>` and
 * delivered here (server/events.ts). The record says which module, which
 * action, which resource and when — nothing else; the run reads the record
 * with its actions and its person's rights.
 *
 * Curated, not everything a module audits: settings, keys and deletions do
 * not start agents. The employee directory and time tracking are left out on
 * purpose — an agent reacting to what a person did at work is the monitoring
 * the AI Act lists as high-risk. `deploy/test/agent-events.test.ts` holds
 * every action here to a literal in that module's server code, so a renamed
 * audit action cannot leave a trigger that never fires.
 */

import { MODULE_LABELS } from './module-labels.js';

export interface EventSource {
  /** The module's slug, as in action names (`support-tickets.find`). */
  slug: string;
  /** Its package id — the caller PS-07 records, so the event's middle part. */
  id: string;
  label: string;
  events: { action: string; label: string }[];
}

export const EVENT_SOURCES: readonly EventSource[] = [
  {
    slug: 'inventory-management',
    id: 'mod-03-inventory-management',
    label: MODULE_LABELS['inventory-management'],
    events: [
      { action: 'product.created', label: 'Product created' },
      { action: 'stock.goods_receipt', label: 'Goods receipt booked' },
      { action: 'stock.goods_issue', label: 'Goods issue booked' },
      { action: 'purchase_order.received', label: 'Purchase order received' },
    ],
  },
  {
    slug: 'invoice-billing',
    id: 'mod-04-invoice-billing',
    label: MODULE_LABELS['invoice-billing'],
    events: [
      { action: 'invoice.issued', label: 'Invoice issued' },
      { action: 'invoice.payment_recorded', label: 'Payment recorded' },
      { action: 'invoice.dunning_notice', label: 'Dunning notice created' },
      { action: 'invoice.cancelled', label: 'Invoice cancelled' },
    ],
  },
  {
    slug: 'procurement-tracker',
    id: 'mod-06-procurement-tracker',
    label: MODULE_LABELS['procurement-tracker'],
    events: [
      { action: 'po.submitted', label: 'Purchase order submitted for approval' },
      { action: 'po.approved', label: 'Purchase order approved' },
      { action: 'po.rejected', label: 'Purchase order rejected' },
    ],
  },
  {
    slug: 'crm-lite',
    id: 'mod-10-crm-lite',
    label: MODULE_LABELS['crm-lite'],
    events: [
      { action: 'company.created', label: 'Company created' },
      { action: 'contact.created', label: 'Contact created' },
      { action: 'deal.created', label: 'Deal created' },
      { action: 'deal.stage_changed', label: 'Deal moved to another stage' },
    ],
  },
  {
    slug: 'support-tickets',
    id: 'mod-12-support-tickets',
    label: MODULE_LABELS['support-tickets'],
    events: [{ action: 'ticket.created', label: 'Ticket received' }],
  },
  {
    slug: 'offers',
    id: 'mod-13-offers',
    label: MODULE_LABELS.offers,
    events: [{ action: 'offer.sent', label: 'Offer sent' }],
  },
  {
    slug: 'subsidies-funds',
    id: 'mod-14-subsidies-funds',
    label: MODULE_LABELS['subsidies-funds'],
    events: [
      { action: 'application.created', label: 'Funding application created' },
      { action: 'application.transitioned', label: 'Funding application changed status' },
      { action: 'tranche.recorded', label: 'Tranche recorded' },
    ],
  },
  {
    slug: 'orders-delivery',
    id: 'mod-17-orders-delivery',
    label: MODULE_LABELS['orders-delivery'],
    events: [
      { action: 'order.confirmed', label: 'Order confirmed' },
      { action: 'order.delivered', label: 'Order delivered' },
      { action: 'order.cancelled', label: 'Order cancelled' },
    ],
  },
];

/** The PS-02 event type for a module's action. */
export function eventTypeOf(slug: string, action: string): string | null {
  const source = EVENT_SOURCES.find((s) => s.slug === slug);
  return source && source.events.some((e) => e.action === action) ? `audit.${source.id}.${action}` : null;
}

/** What a person reads: "Support: Ticket received"; `say` puts both halves into their language. */
export function eventLabel(slug: string, action: string, say: (text: string) => string = (text) => text): string {
  const source = EVENT_SOURCES.find((s) => s.slug === slug);
  const event = source?.events.find((e) => e.action === action);
  return source && event ? `${say(source.label)}: ${say(event.label)}` : `${slug}: ${action}`;
}
