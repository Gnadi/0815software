import type Database from 'better-sqlite3';
import {
  appliedFilters,
  SUMMARY_VERSION,
  type ContextFilter,
  type ModuleSummary,
  type SummaryContext,
  type SummaryItem,
} from '../shared/summary.js';
import { openTickets } from './tickets.js';
import { msg } from '../shared/i18n.js';
import type { Priority, TicketRow } from '../shared/types.js';

/**
 * What MOD-12 tells a shell about itself.
 *
 * Everything MOD-12-specific stays here: the consumer gets figures, short lists
 * and paths, and nothing about the timeline, channels or how an SLA leg is
 * computed. The numbers come from `openTickets`, built from the same query and
 * the same rows as the module's own queue, so a widget cannot disagree with the module.
 */

export const MODULE_ID = 'mod-12-support-tickets';

/**
 * The context this module can narrow by.
 *
 * `party` is deliberately absent: a requester is an email address, not a PS-11
 * party, so there is no id to filter on. Claiming it and quietly ignoring it is
 * exactly what `context.applied` exists to prevent.
 */
const SUPPORTED: ContextFilter[] = ['from', 'to'];

const LIST_LIMIT = 8;

function breached(ticket: TicketRow): boolean {
  return ticket.sla.first_response.breached || ticket.sla.resolution.breached;
}

/** `LOW` alone reads as low stock on a board of all modules, and is that in another language. */
const PRIORITY_BADGES: Record<Priority, string> = { low: msg('LOW PRIORITY'), normal: msg('NORMAL'), high: msg('HIGH'), urgent: msg('URGENT') };

function ticketItem(ticket: TicketRow): SummaryItem {
  return {
    id: ticket.ref,
    title: `${ticket.ref} · ${ticket.subject}`,
    subtitle: [ticket.requester_name, ticket.assignee_name ?? 'unassigned'].join(' · '),
    badge: breached(ticket) ? 'SLA BREACHED' : PRIORITY_BADGES[ticket.priority],
    tone: breached(ticket) ? 'bad' : ticket.priority === 'urgent' || ticket.priority === 'high' ? 'warn' : 'neutral',
    at: ticket.created_at,
    href: `/agent#ticket?ref=${ticket.ref}`,
  };
}

export interface SummaryOptions {
  /** Injectable epoch millis, so SLA state is deterministic in tests. */
  now?: number;
  /** Injectable wall clock for `generated_at`. */
  clock?: () => Date;
}

export function moduleSummary(
  db: Database.Database,
  context: SummaryContext = {},
  options: SummaryOptions = {},
): ModuleSummary {
  const nowMs = options.now ?? Date.now();
  const clock = options.clock ?? (() => new Date());

  const applied = appliedFilters(context, SUPPORTED);

  // Open in the sense that matters to a board: someone still owes a reply.
  const { open, byStatus } = openTickets(db, context, nowMs);
  const unassigned = open.filter((t) => t.assignee_id === null);
  const breaching = open.filter(breached);

  // Oldest first: the point of the widget is what has been waiting longest,
  // and newest-first would bury exactly those.
  const byAge = [...open].sort((a, b) => a.created_at.localeCompare(b.created_at));

  return {
    summary_version: SUMMARY_VERSION,
    module: MODULE_ID,
    generated_at: clock().toISOString(),
    tiles: [
      {
        key: 'open',
        label: 'Open tickets',
        value: String(open.length),
        unit: 'awaiting',
        tone: open.length > 0 ? 'warn' : 'good',
        href: '/agent#queue?status=open',
      },
      {
        key: 'unassigned',
        label: 'Unassigned',
        value: String(unassigned.length),
        unit: 'no agent',
        tone: unassigned.length > 0 ? 'bad' : 'good',
        href: '/agent#queue?status=new',
      },
      {
        key: 'sla_breached',
        label: 'SLA breached',
        value: String(breaching.length),
        unit: 'open',
        tone: breaching.length > 0 ? 'bad' : 'good',
        href: '/agent#queue?status=open',
      },
      {
        key: 'resolved',
        label: 'Resolved',
        value: String(byStatus.resolved + byStatus.closed),
        unit: null,
        tone: 'good',
        href: '/agent#queue?status=resolved',
      },
    ],
    lists: [
      {
        key: 'oldest_open',
        label: 'Waiting longest',
        items: byAge.slice(0, LIST_LIMIT).map(ticketItem),
        href: '/agent#queue?status=open',
      },
      {
        key: 'breaching',
        label: 'Past their SLA',
        items: breaching.slice(0, LIST_LIMIT).map(ticketItem),
        href: '/agent#queue?status=open',
      },
    ],
    context: { supported: SUPPORTED, applied },
  };
}
