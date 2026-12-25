import type Database from 'better-sqlite3';
import {
  isPriority,
  type ActorType,
  type SlaPolicyVersion,
  type Agent,
  type AttachmentInfo,
  type Channel,
  type CommentVisibility,
  type Dashboard,
  type EventPayload,
  type Priority,
  type PriorityBucket,
  type PublicEvent,
  type PublicTicket,
  type Status,
  type TicketDetail,
  type TicketEvent,
  type TicketRow,
  PRIORITIES,
  STATUSES,
} from '../shared/types.js';
import { evaluateSla, AT_RISK_MINUTES } from './sla-config.js';
import { allowedTransitions, canTransition, INITIAL_STATUS } from './status-config.js';
import { attachmentsByEvent, attachmentsByEventIn, storeAttachments, type NewAttachment } from './attachments.js';
import { policyVersions, versionAt } from './policy.js';
import type { Page, PageResult } from './paging.js';
import { csatStats, ratingsOf, rateableResolution } from './csat.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
export function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** Error with an HTTP status and optional per-field details. */
export class DomainError extends Error {
  status: number;
  details: { field: string; message: string }[];

  constructor(status: number, message: string, details: { field: string; message: string }[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** ISO timestamp (seconds precision) from epoch millis — the ONE clock edge. */
export function nowIso(ms: number = Date.now()): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toMs(iso: string): number {
  return Date.parse(iso);
}

export function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

// ── Stored rows ────────────────────────────────────────────────────────
interface TicketStoredRow {
  id: number;
  ref: string;
  requester_name: string;
  requester_email: string;
  subject: string;
  body: string;
  created_at: string;
  erased_at: string | null;
  erased_by: string | null;
}

interface EventStoredRow {
  id: number;
  ticket_id: number;
  type: TicketEvent['type'];
  actor: string;
  actor_type: ActorType;
  visibility: CommentVisibility | null;
  payload: string;
  created_at: string;
}

function getTicketRow(db: Database.Database, ref: string): TicketStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM tickets WHERE ref = ?').get(ref) as TicketStoredRow | undefined,
    'Ticket',
  );
}

/** A ticket that still takes something. An erased one is a record of times, with nobody to answer (server/erase.ts). */
function getLiveTicketRow(db: Database.Database, ref: string): TicketStoredRow {
  const ticket = getTicketRow(db, ref);
  if (ticket.erased_at !== null) throw new DomainError(409, `The requester of ${ref} was erased; the ticket takes nothing more`);
  return ticket;
}

function toEvent(row: EventStoredRow, files: Map<number, AttachmentInfo[]>): TicketEvent {
  return {
    id: row.id,
    type: row.type,
    actor: row.actor,
    actor_type: row.actor_type,
    visibility: row.visibility,
    created_at: row.created_at,
    payload: JSON.parse(row.payload) as EventPayload,
    attachments: files.get(row.id) ?? [],
  };
}

export function eventsOf(db: Database.Database, ticketId: number): TicketEvent[] {
  const rows = db
    .prepare('SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY created_at, id')
    .all(ticketId) as EventStoredRow[];
  const files = attachmentsByEvent(db, ticketId);
  return rows.map((row) => toEvent(row, files));
}

/**
 * The timelines of many tickets, two queries in all, keyed by ticket id —
 * what a list reads instead of `eventsOf` per row (which was three queries a
 * ticket). `ticketScope` is a subquery of ticket ids, or null for every
 * ticket. Per ticket the order is the one `eventsOf` gives, which the fold
 * depends on.
 */
function eventsByTicket(db: Database.Database, ticketScope: string | null, params: Record<string, unknown> = {}): Map<number, TicketEvent[]> {
  const where = ticketScope === null ? '' : `WHERE ticket_id IN (${ticketScope})`;
  const rows = db
    .prepare(`SELECT * FROM ticket_events ${where} ORDER BY ticket_id, created_at, id`)
    .all(params) as EventStoredRow[];
  const files = attachmentsByEventIn(db, ticketScope, params);
  const byTicket = new Map<number, TicketEvent[]>();
  for (const row of rows) {
    const list = byTicket.get(row.ticket_id) ?? [];
    list.push(toEvent(row, files));
    byTicket.set(row.ticket_id, list);
  }
  return byTicket;
}

/** Agent names, loaded once per list rather than once per row. */
function agentNames(db: Database.Database): Map<number, string> {
  return new Map((db.prepare('SELECT id, name FROM agents').all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
}

// ── Derived current state (folded from the append-only timeline) ───────
export interface DerivedState {
  status: Status;
  priority: Priority;
  assignee_id: number | null;
  channel: Channel;
  first_response_at: string | null;
  resolved_at: string | null;
  updated_at: string;
  /** When it waited on the requester: [entered pending, left it — null while it still does]. */
  pending: [string, string | null][];
  /** When it lay resolved before somebody reopened it: [resolved, reopened]. */
  settled: [string, string][];
}

/**
 * Fold the event stream into the ticket's current state. This is THE
 * definition of "current" — no column holds any of it.
 *   status    starts at INITIAL_STATUS, walked by status_change events
 *   priority  the created event's channel payload, walked by priority_change
 *   assignee  the latest assignment event
 *   first_response_at  the earliest PUBLIC comment authored by an AGENT
 *   resolved_at        when it entered `resolved`, for as long as it holds: a
 *                      reopened ticket is unresolved again
 */
export function deriveState(events: TicketEvent[], createdAt: string): DerivedState {
  let status: Status = INITIAL_STATUS;
  let priority: Priority = 'normal';
  let assignee: number | null = null;
  let channel: Channel = 'web';
  let firstResponseAt: string | null = null;
  let resolvedAt: string | null = null;
  let updatedAt = createdAt;
  const pending: [string, string | null][] = [];
  const settled: [string, string][] = [];

  for (const ev of events) {
    updatedAt = ev.created_at;
    switch (ev.type) {
      case 'created':
        if (isPriority(ev.payload.to_priority)) priority = ev.payload.to_priority;
        if (ev.payload.channel) channel = ev.payload.channel;
        break;
      case 'status_change':
        if (ev.payload.to) {
          if (status === 'pending' && ev.payload.to !== 'pending') pending[pending.length - 1]![1] = ev.created_at;
          if (ev.payload.to === 'pending' && status !== 'pending') pending.push([ev.created_at, null]);
          status = ev.payload.to;
          if (ev.payload.to === 'resolved' && resolvedAt === null) resolvedAt = ev.created_at;
          if (ev.payload.to !== 'resolved' && ev.payload.to !== 'closed' && resolvedAt !== null) {
            settled.push([resolvedAt, ev.created_at]);
            resolvedAt = null;
          }
        }
        break;
      case 'priority_change':
        if (ev.payload.to_priority && isPriority(ev.payload.to_priority)) {
          priority = ev.payload.to_priority;
        }
        break;
      case 'assignment':
        assignee = ev.payload.assignee_id ?? null;
        break;
      case 'comment':
        if (ev.visibility === 'public' && ev.actor_type === 'agent' && firstResponseAt === null) {
          firstResponseAt = ev.created_at;
        }
        break;
    }
  }

  return {
    status,
    priority,
    assignee_id: assignee,
    channel,
    first_response_at: firstResponseAt,
    resolved_at: resolvedAt,
    updated_at: updatedAt,
    pending,
    settled,
  };
}

function agentName(db: Database.Database, id: number | null): string | null {
  if (id === null) return null;
  const row = db.prepare('SELECT name FROM agents WHERE id = ?').get(id) as { name: string } | undefined;
  return row?.name ?? null;
}

function buildRow(
  db: Database.Database,
  ticket: TicketStoredRow,
  events: TicketEvent[],
  nowMs: number,
  versions: readonly SlaPolicyVersion[] = policyVersions(db),
  agents?: ReadonlyMap<number, string>,
): TicketRow {
  const state = deriveState(events, ticket.created_at);
  // Held to the policy in force when it came in — see server/policy.ts.
  const version = versionAt(versions, ticket.created_at);
  const sla = evaluateSla({
    createdMs: toMs(ticket.created_at),
    priority: state.priority,
    firstResponseMs: state.first_response_at ? toMs(state.first_response_at) : null,
    resolvedMs: state.resolved_at ? toMs(state.resolved_at) : null,
    nowMs,
    policy: version.policy,
    policyVersion: version.id,
    pending: state.pending.map(([a, b]) => [toMs(a), b === null ? null : toMs(b)] as const),
    settled: state.settled.map(([a, b]) => [toMs(a), toMs(b)] as const),
  });
  return {
    id: ticket.id,
    ref: ticket.ref,
    subject: ticket.subject,
    requester_name: ticket.requester_name,
    requester_email: ticket.requester_email,
    status: state.status,
    priority: state.priority,
    assignee_id: state.assignee_id,
    assignee_name: agents ? (state.assignee_id === null ? null : (agents.get(state.assignee_id) ?? null)) : agentName(db, state.assignee_id),
    channel: state.channel,
    created_at: ticket.created_at,
    updated_at: state.updated_at,
    erased_at: ticket.erased_at,
    sla,
  };
}

export function ticketDetail(db: Database.Database, ref: string, nowMs: number): TicketDetail {
  const ticket = getTicketRow(db, ref);
  const events = eventsOf(db, ticket.id);
  const row = buildRow(db, ticket, events, nowMs);
  const state = deriveState(events, ticket.created_at);
  return {
    ...row,
    body: ticket.body,
    first_response_at: state.first_response_at,
    resolved_at: state.resolved_at,
    events,
    erased_by: ticket.erased_by,
    allowed_transitions: ticket.erased_at === null ? allowedTransitions(row.status) : [],
    ratings: ratingsOf(db, ticket.id),
  };
}

export interface ListOpts {
  status?: Status;
  priority?: Priority;
  assignee?: number | 'unassigned';
  search?: string;
}

/**
 * `deriveState`'s status, priority and assignee as SQL — the last event of
 * each kind wins, in the timeline's own order — so the queue's filters run
 * before LIMIT. The page's rows are still built by `deriveState`; the paging
 * tests hold the two to the same answer.
 */
const lastEvent = (select: string, where: string) =>
  `(SELECT ${select} FROM ticket_events e WHERE e.ticket_id = t.id AND ${where} ORDER BY e.created_at DESC, e.id DESC LIMIT 1)`;
const PRIORITY_LIST = PRIORITIES.map((p) => `'${p}'`).join(', ');
const DERIVED_SQL = `
  COALESCE(${lastEvent("json_extract(e.payload, '$.to')", "e.type = 'status_change' AND COALESCE(json_extract(e.payload, '$.to'), '') <> ''")},
           '${INITIAL_STATUS}') AS d_status,
  COALESCE(${lastEvent("json_extract(e.payload, '$.to_priority')", `e.type IN ('created', 'priority_change') AND json_extract(e.payload, '$.to_priority') IN (${PRIORITY_LIST})`)},
           'normal') AS d_priority,
  ${lastEvent("json_extract(e.payload, '$.assignee_id')", "e.type = 'assignment'")} AS d_assignee`;

function ticketQuery(opts: ListOpts): { sql: string; params: Record<string, unknown> } {
  const search = opts.search?.trim();
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (opts.status) {
    clauses.push('d_status = @status');
    params.status = opts.status;
  }
  if (opts.priority) {
    clauses.push('d_priority = @priority');
    params.priority = opts.priority;
  }
  if (opts.assignee === 'unassigned') clauses.push('d_assignee IS NULL');
  else if (typeof opts.assignee === 'number') {
    clauses.push('d_assignee = @assignee');
    params.assignee = opts.assignee;
  }
  if (search) params.s = likeTerm(search);
  const sql = `SELECT * FROM (
      SELECT t.*, ${DERIVED_SQL} FROM tickets t
      ${search ? "WHERE t.ref LIKE @s ESCAPE '\\' OR t.subject LIKE @s ESCAPE '\\' OR t.requester_name LIKE @s ESCAPE '\\' OR t.requester_email LIKE @s ESCAPE '\\'" : ''}
    ) ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}`;
  return { sql, params };
}

function rowsFor(db: Database.Database, tickets: TicketStoredRow[], nowMs: number): TicketRow[] {
  if (tickets.length === 0) return [];
  const versions = policyVersions(db);
  const agents = agentNames(db);
  // Ids come from the database as integers, so they are safe to inline.
  const events = eventsByTicket(db, tickets.map((t) => t.id).join(', '));
  return tickets.map((t) => buildRow(db, t, events.get(t.id) ?? [], nowMs, versions, agents));
}

/** One ticket as the queue shows it. */
export function ticketRow(db: Database.Database, id: number, nowMs: number): TicketRow | undefined {
  return rowsFor(db, db.prepare('SELECT * FROM tickets WHERE id = ?').all(id) as TicketStoredRow[], nowMs)[0];
}

/** Every matching ticket — for the summary and the inbox, which need them all. */
export function listTickets(db: Database.Database, opts: ListOpts, nowMs: number): TicketRow[] {
  const { sql, params } = ticketQuery(opts);
  return rowsFor(db, db.prepare(`${sql} ORDER BY created_at DESC, id DESC`).all(params) as TicketStoredRow[], nowMs);
}

/**
 * What a dashboard asks: the tickets still open, in full, and how many there
 * are in each status. Settled ones are counted by status alone — a helpdesk keeps them
 * for good, and rebuilding the timeline of every one of them held up the queue
 * on each refresh of each board.
 */
export function openTickets(db: Database.Database, range: { from?: string; to?: string }, nowMs: number): { open: TicketRow[]; byStatus: Record<Status, number> } {
  const matching = db
    .prepare(
      `SELECT * FROM (${ticketQuery({}).sql})
        WHERE (@from IS NULL OR substr(created_at, 1, 10) >= @from) AND (@to IS NULL OR substr(created_at, 1, 10) <= @to)
        ORDER BY created_at DESC, id DESC`,
    )
    .all({ from: range.from ?? null, to: range.to ?? null }) as (TicketStoredRow & { d_status: Status })[];
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const t of matching) byStatus[t.d_status] += 1;
  const open = matching.filter((t) => t.d_status !== 'resolved' && t.d_status !== 'closed');
  return { open: rowsFor(db, open, nowMs), byStatus };
}

/** One page of the queue, and how many tickets match in all. */
export function listTicketsPage(db: Database.Database, opts: ListOpts, page: Page, nowMs: number): PageResult<TicketRow> {
  const { sql, params } = ticketQuery(opts);
  const tickets = db
    .prepare(`${sql} ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: page.limit, offset: page.offset }) as TicketStoredRow[];
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${sql})`).get(params) as { total: number };
  return { rows: rowsFor(db, tickets, nowMs), total };
}

// ── Public (requester-facing) projection ───────────────────────────────
// Only the created event, PUBLIC comments and status changes are exposed.
// Internal notes, assignments and priority changes never leave the queue.
export function publicView(db: Database.Database, ref: string, opts: { ratings: boolean } = { ratings: false }): PublicTicket {
  const ticket = getTicketRow(db, ref);
  const events = eventsOf(db, ticket.id);
  const state = deriveState(events, ticket.created_at);
  const publicEvents: PublicEvent[] = [];
  for (const ev of events) {
    if (ev.type === 'created') {
      publicEvents.push({
        type: 'created',
        author: ticket.requester_name,
        author_type: 'requester',
        created_at: ev.created_at,
        attachments: ev.attachments,
      });
    } else if (ev.type === 'status_change' && ev.payload.to) {
      publicEvents.push({
        type: 'status_change',
        author: ev.actor,
        author_type: ev.actor_type,
        to: ev.payload.to,
        created_at: ev.created_at,
        attachments: [],
      });
    } else if (ev.type === 'comment' && ev.visibility === 'public') {
      publicEvents.push({
        type: 'comment',
        author: ev.actor,
        author_type: ev.actor_type,
        body: ev.payload.body,
        created_at: ev.created_at,
        attachments: ev.attachments,
      });
    }
  }
  let rating: PublicTicket['rating'] = null;
  if (opts.ratings) {
    const given = ratingsOf(db, ticket.id).at(-1);
    rating = {
      can_rate: rateableResolution(db, ticket.id, events, state.status) !== null,
      given: given ? { score: given.score, comment: given.comment, created_at: given.created_at } : null,
    };
  }
  return {
    ref: ticket.ref,
    subject: ticket.subject,
    status: state.status,
    priority: state.priority,
    created_at: ticket.created_at,
    updated_at: state.updated_at,
    events: publicEvents,
    rating,
  };
}

// ── Writes (all append events; nothing is ever mutated) ────────────────
function appendEvent(
  db: Database.Database,
  ticketId: number,
  ev: {
    type: TicketEvent['type'];
    actor: string;
    actorType: ActorType;
    visibility?: CommentVisibility | null;
    payload: EventPayload;
    at: string;
  },
): number {
  const info = db.prepare(
    `INSERT INTO ticket_events (ticket_id, type, actor, actor_type, visibility, payload, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ticketId,
    ev.type,
    ev.actor,
    ev.actorType,
    ev.visibility ?? null,
    JSON.stringify(ev.payload),
    ev.at,
  );
  return Number(info.lastInsertRowid);
}

export interface NewTicketInput {
  requesterName: string;
  requesterEmail: string;
  subject: string;
  body: string;
  priority: Priority;
  channel: Channel;
  actor: string;
  actorType: ActorType;
  at: string;
  attachments?: readonly NewAttachment[];
}

/**
 * Create a ticket. The ref (TKT-<year>-<seq>) is assigned from a per-year
 * counter in the same transaction as the insert. The opening `created`
 * event freezes the intake channel and initial priority; the ticket
 * starts in INITIAL_STATUS purely by derivation.
 */
export function createTicket(db: Database.Database, input: NewTicketInput): string {
  const year = Number(input.at.slice(0, 4));
  return db.transaction(() => {
    const counter = db
      .prepare(
        `INSERT INTO ticket_counters (year, last_seq) VALUES (?, 1)
         ON CONFLICT (year) DO UPDATE SET last_seq = last_seq + 1
         RETURNING last_seq`,
      )
      .get(year) as { last_seq: number };
    const ref = `TKT-${year}-${String(counter.last_seq).padStart(4, '0')}`;
    const info = db
      .prepare(
        `INSERT INTO tickets (ref, requester_name, requester_email, subject, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(ref, input.requesterName, input.requesterEmail, input.subject, input.body, input.at);
    const ticketId = Number(info.lastInsertRowid);
    const eventId = appendEvent(db, ticketId, {
      type: 'created',
      actor: input.actor,
      actorType: input.actorType,
      payload: { channel: input.channel, to_priority: input.priority },
      at: input.at,
    });
    if (input.attachments?.length) storeAttachments(db, ticketId, eventId, input.attachments, input.at);
    return ref;
  })();
}

/** Change status. Illegal transition → 422. Same status is a no-op 422. */
export function changeStatus(
  db: Database.Database,
  ref: string,
  to: Status,
  actor: string,
  actorType: ActorType,
  at: string,
): number {
  const ticket = getLiveTicketRow(db, ref);
  const state = deriveState(eventsOf(db, ticket.id), ticket.created_at);
  if (to === state.status) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'to', message: `Ticket is already ${to}` },
    ]);
  }
  if (!canTransition(state.status, to)) {
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'to',
        message: `Illegal transition ${state.status} → ${to} (allowed: ${allowedTransitions(state.status).join(', ') || 'none'})`,
      },
    ]);
  }
  return appendEvent(db, ticket.id, {
    type: 'status_change',
    actor,
    actorType,
    payload: { from: state.status, to },
    at,
  });
}

/** Change priority. New priority must differ; SLA is re-derived from it. */
export function changePriority(
  db: Database.Database,
  ref: string,
  to: Priority,
  actor: string,
  at: string,
): void {
  const ticket = getLiveTicketRow(db, ref);
  const state = deriveState(eventsOf(db, ticket.id), ticket.created_at);
  if (to === state.priority) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'priority', message: `Ticket is already ${to} priority` },
    ]);
  }
  appendEvent(db, ticket.id, {
    type: 'priority_change',
    actor,
    actorType: 'agent',
    payload: { from_priority: state.priority, to_priority: to },
    at,
  });
}

/** Assign (or, with null, unassign) the ticket. Appends an assignment event. */
export function assignTicket(
  db: Database.Database,
  ref: string,
  assigneeId: number | null,
  actor: string,
  at: string,
): void {
  const ticket = getLiveTicketRow(db, ref);
  let name: string | null = null;
  if (assigneeId !== null) {
    const agent = db.prepare('SELECT name FROM agents WHERE id = ?').get(assigneeId) as
      | { name: string }
      | undefined;
    if (!agent) {
      throw new DomainError(422, 'Validation failed', [
        { field: 'assignee_id', message: `No agent with id ${assigneeId}` },
      ]);
    }
    name = agent.name;
  }
  const state = deriveState(eventsOf(db, ticket.id), ticket.created_at);
  if (state.assignee_id === assigneeId) {
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'assignee_id',
        message: assigneeId === null ? 'Ticket is already unassigned' : `Ticket is already assigned to ${name}`,
      },
    ]);
  }
  appendEvent(db, ticket.id, {
    type: 'assignment',
    actor,
    actorType: 'agent',
    payload: { assignee_id: assigneeId, assignee_name: name },
    at,
  });
}

export interface CommentInput {
  body: string;
  visibility: CommentVisibility;
  actor: string;
  actorType: ActorType;
  at: string;
  attachments?: readonly NewAttachment[];
  /** The canned response the text started from. */
  cannedId?: number;
  /** Arrived by email from someone other than the requester (server/mailbox.ts). */
  otherSender?: string;
}

/**
 * Append a comment, with its files. A public requester follow-up puts a
 * ticket that is not open on the desk's side back there: a status_change to
 * `open` is appended right after the comment — ending the wait for the
 * requester (`pending`), or REOPENING a resolved or closed one, tagged so. Internal notes are
 * agent-only — but for mail from someone other than the requester, which
 * the mailbox keeps internal. Returns the comment's event id.
 */
export function addComment(db: Database.Database, ref: string, input: CommentInput): number {
  const ticket = getLiveTicketRow(db, ref);
  const state = deriveState(eventsOf(db, ticket.id), ticket.created_at);
  // A note from someone other than the requester is the one exception: it is
  // an agent's to judge, so it stays internal whoever wrote it.
  if (input.visibility === 'internal' && input.actorType !== 'agent' && input.otherSender === undefined) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'visibility', message: 'Only agents can add internal notes' },
    ]);
  }
  const payload: EventPayload = { body: input.body };
  if (input.cannedId !== undefined) payload.canned_id = input.cannedId;
  if (input.otherSender !== undefined) payload.other_sender = input.otherSender;
  return db.transaction(() => {
    const eventId = appendEvent(db, ticket.id, {
      type: 'comment',
      actor: input.actor,
      actorType: input.actorType,
      visibility: input.visibility,
      payload,
      at: input.at,
    });
    if (input.attachments?.length) storeAttachments(db, ticket.id, eventId, input.attachments, input.at);
    // Only what the requester says publicly reopens: a note kept internal
    // (mail from another sender) is an agent's to act on.
    if (input.actorType === 'requester' && input.visibility === 'public' && state.status !== 'new' && state.status !== 'open') {
      appendEvent(db, ticket.id, {
        type: 'status_change',
        actor: input.actor,
        actorType: 'system',
        payload: { from: state.status, to: 'open', ...(state.status === 'pending' ? {} : { reopened: true }) },
        at: input.at,
      });
    }
    return eventId;
  })();
}

// ── Email intake matching ──────────────────────────────────────────────
/** A ticket the given ref points at, if it exists and is neither closed nor erased. */
export function openTicketByRef(db: Database.Database, ref: string): TicketStoredRow | null {
  const ticket = db.prepare('SELECT * FROM tickets WHERE ref = ?').get(ref) as
    | TicketStoredRow
    | undefined;
  // Whoever writes after an erasure is a new requester.
  if (!ticket || ticket.erased_at !== null) return null;
  const state = deriveState(eventsOf(db, ticket.id), ticket.created_at);
  return state.status === 'closed' ? null : ticket;
}

// ── Agents ─────────────────────────────────────────────────────────────
export function listAgents(db: Database.Database): Agent[] {
  return db.prepare('SELECT * FROM agents ORDER BY name').all() as Agent[];
}

/** Add someone to the roster, or change their name or email. */
export function saveAgent(db: Database.Database, id: number | null, input: { name: string; email: string }): Agent {
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  const errors: { field: string; message: string }[] = [];
  if (name === '' || name.length > 120) errors.push({ field: 'name', message: 'Name is required (max 120 characters)' });
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) errors.push({ field: 'email', message: 'A valid email address is required' });
  if (errors.length === 0 && db.prepare('SELECT 1 FROM agents WHERE lower(email) = ? AND id IS NOT ?').get(email, id)) {
    errors.push({ field: 'email', message: 'Another agent has this email address' });
  }
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  if (id === null) {
    id = Number(db.prepare('INSERT INTO agents (name, email, created_at) VALUES (?, ?, ?)').run(name, email, nowIso()).lastInsertRowid);
  } else if (db.prepare('UPDATE agents SET name = ?, email = ? WHERE id = ?').run(name, email, id).changes === 0) {
    throw new DomainError(404, 'Support agent not found');
  }
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Agent;
}

// ── SLA dashboard (all derived) ────────────────────────────────────────
export function dashboard(db: Database.Database, nowMs: number): Dashboard {
  const { open, byStatus } = openTickets(db, {}, nowMs);
  const byPriority = new Map<Priority, PriorityBucket>(
    PRIORITIES.map((p) => [p, { priority: p, open: 0, at_risk: 0, breached: 0 }]),
  );
  const totals = { open: 0, at_risk: 0, breached: 0, unassigned: 0, paused: 0 };

  for (const row of open) {
    const bucket = byPriority.get(row.priority)!;
    bucket.open += 1;
    totals.open += 1;
    if (row.assignee_id === null) totals.unassigned += 1;
    if (row.sla.resolution.state === 'paused') totals.paused += 1;
    const breached = row.sla.first_response.breached || row.sla.resolution.breached;
    const atRisk =
      !breached &&
      (row.sla.first_response.state === 'at_risk' || row.sla.resolution.state === 'at_risk');
    if (breached) {
      bucket.breached += 1;
      totals.breached += 1;
    } else if (atRisk) {
      bucket.at_risk += 1;
      totals.at_risk += 1;
    }
  }

  return {
    by_priority: PRIORITIES.map((p) => byPriority.get(p)!),
    by_status: byStatus,
    totals,
    csat: csatStats(db),
  };
}

export { AT_RISK_MINUTES };
