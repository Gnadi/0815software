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
    label: 'Lager',
    events: [
      { action: 'product.created', label: 'Artikel angelegt' },
      { action: 'stock.goods_receipt', label: 'Wareneingang gebucht' },
      { action: 'stock.goods_issue', label: 'Warenausgang gebucht' },
      { action: 'purchase_order.received', label: 'Bestellung eingegangen' },
    ],
  },
  {
    slug: 'invoice-billing',
    id: 'mod-04-invoice-billing',
    label: 'Rechnungen',
    events: [
      { action: 'invoice.issued', label: 'Rechnung gestellt' },
      { action: 'invoice.payment_recorded', label: 'Zahlung erfasst' },
      { action: 'invoice.dunning_notice', label: 'Mahnung erstellt' },
      { action: 'invoice.cancelled', label: 'Rechnung storniert' },
    ],
  },
  {
    slug: 'procurement-tracker',
    id: 'mod-06-procurement-tracker',
    label: 'Einkauf',
    events: [
      { action: 'po.submitted', label: 'Bestellung zur Freigabe eingereicht' },
      { action: 'po.approved', label: 'Bestellung freigegeben' },
      { action: 'po.rejected', label: 'Bestellung abgelehnt' },
    ],
  },
  {
    slug: 'crm-lite',
    id: 'mod-10-crm-lite',
    label: 'CRM',
    events: [
      { action: 'company.created', label: 'Firma angelegt' },
      { action: 'contact.created', label: 'Kontakt angelegt' },
      { action: 'deal.created', label: 'Verkaufschance angelegt' },
      { action: 'deal.stage_changed', label: 'Verkaufschance in neuer Phase' },
    ],
  },
  {
    slug: 'support-tickets',
    id: 'mod-12-support-tickets',
    label: 'Support',
    events: [{ action: 'ticket.created', label: 'Ticket eingegangen' }],
  },
  {
    slug: 'offers',
    id: 'mod-13-offers',
    label: 'Angebote',
    events: [{ action: 'offer.sent', label: 'Angebot versendet' }],
  },
  {
    slug: 'subsidies-funds',
    id: 'mod-14-subsidies-funds',
    label: 'Förderungen',
    events: [
      { action: 'application.created', label: 'Förderantrag angelegt' },
      { action: 'application.transitioned', label: 'Förderantrag im neuen Status' },
      { action: 'tranche.recorded', label: 'Tranche erfasst' },
    ],
  },
  {
    slug: 'orders-delivery',
    id: 'mod-17-orders-delivery',
    label: 'Aufträge',
    events: [
      { action: 'order.confirmed', label: 'Auftrag bestätigt' },
      { action: 'order.delivered', label: 'Auftrag geliefert' },
      { action: 'order.cancelled', label: 'Auftrag storniert' },
    ],
  },
];

/** The PS-02 event type for a module's action. */
export function eventTypeOf(slug: string, action: string): string | null {
  const source = EVENT_SOURCES.find((s) => s.slug === slug);
  return source && source.events.some((e) => e.action === action) ? `audit.${source.id}.${action}` : null;
}

/** What a person reads: "Support: Ticket eingegangen". */
export function eventLabel(slug: string, action: string): string {
  const source = EVENT_SOURCES.find((s) => s.slug === slug);
  const event = source?.events.find((e) => e.action === action);
  return source && event ? `${source.label}: ${event.label}` : `${slug}: ${action}`;
}
