import type Database from 'better-sqlite3';
import { businessDate } from './business-date.js';
import { computeTotals, lineNetCents } from '../shared/money.js';
import type {
  Customer,
  OfferDetail,
  OfferEvent,
  OfferFollowup,
  OfferLine,
  OfferRecipient,
  OfferRow,
  OfferStatus,
  StoredStatus,
} from '../shared/types.js';
import { msg } from '../shared/i18n.js';
import { houseLanguage } from './language.js';
import { offerToken } from './tokens.js';
import type { Page, PageResult } from './paging.js';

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

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * "YYYY-MM-DD" for today in the business time zone — the default reference
 * date for expiry. Not the UTC day: until 01:00/02:00 that is still
 * yesterday, and an offer valid until yesterday could still be accepted.
 */
export function todayIso(): string {
  return businessDate();
}

/** date + n days, both as "YYYY-MM-DD". */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

export function getCustomer(db: Database.Database, id: number): Customer {
  return requireRow(
    db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as Customer | undefined,
    'Customer',
  );
}

interface OfferStoredRow {
  id: number;
  number: string | null;
  customer_id: number;
  title: string;
  status: StoredStatus;
  valid_until: string | null;
  intro: string | null;
  terms: string | null;
  sent_at: string | null;
  supersedes_id: number | null;
  created_at: string;
  recipient: string | null;
  language: string | null;
  sender: string | null;
}

/** Who the offer is addressed to — as sent, or the customer as they are while it is a draft. */
function recipientOf(db: Database.Database, offer: OfferStoredRow): OfferRecipient {
  if (offer.recipient !== null) return JSON.parse(offer.recipient) as OfferRecipient;
  const { name, contact_person, email, vat_id, address } = getCustomer(db, offer.customer_id);
  return { name, contact_person, email, vat_id, address };
}

/** Our own letterhead on a sent offer; null for a draft, and for one sent before it was kept. */
export function senderOf<T>(db: Database.Database, id: number): T | null {
  const { sender } = getOffer(db, id);
  return sender === null ? null : (JSON.parse(sender) as T);
}

/** The language an offer went out in; null for a draft, which is still in the company's. */
export function languageOf(db: Database.Database, id: number): string | null {
  return getOffer(db, id).language;
}

function getOffer(db: Database.Database, id: number): OfferStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM offers WHERE id = ?').get(id) as OfferStoredRow | undefined,
    'Offer',
  );
}

function offerLines(db: Database.Database, offerId: number): OfferLine[] {
  const rows = db
    .prepare('SELECT * FROM offer_lines WHERE offer_id = ? ORDER BY position, id')
    .all(offerId) as Omit<OfferLine, 'net_cents'>[];
  return rows.map((row) => ({ ...row, net_cents: lineNetCents(row) }));
}

/** "expired" is a sent offer whose validity date is strictly before the clock. */
function isExpired(stored: StoredStatus, validUntil: string | null, today: string): boolean {
  return stored === 'sent' && validUntil !== null && validUntil < today;
}

/** Named for the catalogue: a refusal ends in "(status: accepted)", and the reader's language has a word for that. */
export const STATUS_WORDS = [msg('draft'), msg('sent'), msg('accepted'), msg('rejected'), msg('withdrawn'), msg('superseded'), msg('expired')];

/** Derived lifecycle status: a sent offer past its validity is "expired". */
function derivedStatus(stored: StoredStatus, validUntil: string | null, today: string): OfferStatus {
  return isExpired(stored, validUntil, today) ? 'expired' : stored;
}

type ListedOffer = OfferStoredRow & { customer_name: string; superseded_by_id: number | null };

/** List rows with every page's lines loaded in one query, not one per offer. */
function toRows(db: Database.Database, offers: ListedOffer[], today: string): OfferRow[] {
  if (offers.length === 0) return [];
  const lines = db
    .prepare(`SELECT * FROM offer_lines WHERE offer_id IN (${offers.map(() => '?').join(', ')}) ORDER BY offer_id, position, id`)
    .all(...offers.map((o) => o.id)) as (Omit<OfferLine, 'net_cents'> & { offer_id: number })[];
  const linesOf = new Map<number, OfferLine[]>();
  for (const row of lines) linesOf.set(row.offer_id, [...(linesOf.get(row.offer_id) ?? []), { ...row, net_cents: lineNetCents(row) }]);
  return offers.map((offer) => {
    const totals = computeTotals(linesOf.get(offer.id) ?? []);
    return {
      id: offer.id,
      number: offer.number,
      customer_id: offer.customer_id,
      customer_name: offer.customer_name,
      title: offer.title,
      status: derivedStatus(offer.status, offer.valid_until, today),
      valid_until: offer.valid_until,
      expired: isExpired(offer.status, offer.valid_until, today),
      sent_at: offer.sent_at,
      net_cents: totals.net_cents,
      vat_cents: totals.vat_cents,
      gross_cents: totals.gross_cents,
      supersedes_id: offer.supersedes_id,
      superseded_by_id: offer.superseded_by_id,
      created_at: offer.created_at,
    };
  });
}

/** The name on the offer: as sent, else the customer's. */
const NAME_SQL = "COALESCE(json_extract(o.recipient, '$.name'), c.name)";

const LISTED_SELECT = `SELECT o.*, ${NAME_SQL} AS customer_name,
    (SELECT x.id FROM offers x WHERE x.supersedes_id = o.id AND x.status <> 'draft' ORDER BY x.id LIMIT 1) AS superseded_by_id
  FROM offers o JOIN customers c ON c.id = o.customer_id`;

function toRow(db: Database.Database, offer: OfferStoredRow, today: string): OfferRow {
  return toRows(db, [db.prepare(`${LISTED_SELECT} WHERE o.id = ?`).get(offer.id) as ListedOffer], today)[0]!;
}

export interface ListOptions {
  search?: string;
  status?: OfferStatus;
}

// `derivedStatus` in SQL, so the status filter runs before LIMIT.
const STATUS_SQL = "CASE WHEN o.status = 'sent' AND o.valid_until IS NOT NULL AND o.valid_until < @today THEN 'expired' ELSE o.status END";
const LIST_ORDER = 'ORDER BY o.number IS NULL DESC, o.created_at DESC, o.id DESC';

function offerWhere(opts: ListOptions, today: string): { where: string; params: Record<string, unknown> } {
  const search = opts.search?.trim();
  const clauses: string[] = [];
  const params: Record<string, unknown> = { today };
  if (search) {
    clauses.push("(o.number LIKE @s ESCAPE '\\' OR o.title LIKE @s ESCAPE '\\' OR c.name LIKE @s ESCAPE '\\' OR " + `${NAME_SQL} LIKE @s ESCAPE '\\')`);
    params.s = likeTerm(search);
  }
  if (opts.status) {
    clauses.push(`${STATUS_SQL} = @status`);
    params.status = opts.status;
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Every matching offer — for the summary, the dashboard stats and the CSV export. */
export function listOffers(db: Database.Database, opts: ListOptions = {}, today = todayIso()): OfferRow[] {
  const { where, params } = offerWhere(opts, today);
  return toRows(db, db.prepare(`${LISTED_SELECT} ${where} ${LIST_ORDER}`).all(params) as ListedOffer[], today);
}

/** One page of the offers screen, and how many match in all. */
export function listOffersPage(db: Database.Database, opts: ListOptions, page: Page, today = todayIso()): PageResult<OfferRow> {
  const { where, params } = offerWhere(opts, today);
  const rows = db
    .prepare(`${LISTED_SELECT} ${where} ${LIST_ORDER} LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: page.limit, offset: page.offset }) as ListedOffer[];
  const { total } = db
    .prepare(`SELECT COUNT(*) AS total FROM offers o JOIN customers c ON c.id = o.customer_id ${where}`)
    .get(params) as { total: number };
  return { rows: toRows(db, rows, today), total };
}

export interface DetailContext {
  today?: string;
  /** When set, fills the public acceptance token/link for numbered offers. */
  secret?: string;
  publicBaseUrl?: string;
}

export function offerDetail(db: Database.Database, id: number, ctx: DetailContext = {}): OfferDetail {
  const today = ctx.today ?? todayIso();
  const offer = getOffer(db, id);
  const row = toRow(db, offer, today);
  const lines = offerLines(db, offer.id);
  const totals = computeTotals(lines);
  const events = db
    .prepare('SELECT * FROM offer_events WHERE offer_id = ? ORDER BY created_at, id')
    .all(id) as OfferEvent[];

  const supersedesNumber = offer.supersedes_id
    ? ((db.prepare('SELECT number FROM offers WHERE id = ?').get(offer.supersedes_id) as
        | { number: string | null }
        | undefined)?.number ?? null)
    : null;
  const supersededByNumber = row.superseded_by_id
    ? ((db.prepare('SELECT number FROM offers WHERE id = ?').get(row.superseded_by_id) as
        | { number: string | null }
        | undefined)?.number ?? null)
    : null;

  let publicToken: string | null = null;
  let publicPath: string | null = null;
  if (ctx.secret && offer.number) {
    publicToken = offerToken(ctx.secret, offer.number);
    publicPath = `/offer/${encodeURIComponent(offer.number)}?token=${publicToken}`;
  }

  return {
    ...row,
    recipient: recipientOf(db, offer),
    revision_draft_id: revisionDraftOf(db, offer.id),
    intro: offer.intro,
    terms: offer.terms,
    discount_cents: totals.discount_cents,
    lines,
    vat_breakdown: totals.by_rate,
    events,
    followups: followupsOf(db, offer.id),
    supersedes_number: supersedesNumber,
    superseded_by_number: supersededByNumber,
    public_token: publicToken,
    public_path: publicPath,
  };
}

function revisionDraftOf(db: Database.Database, id: number): number | null {
  const row = db.prepare("SELECT id FROM offers WHERE supersedes_id = ? AND status = 'draft'").get(id) as { id: number } | undefined;
  return row?.id ?? null;
}

/** What other modules made of this offer, oldest first. */
export function followupsOf(db: Database.Database, offerId: number): OfferFollowup[] {
  return db
    .prepare('SELECT kind, reference, actor, created_at FROM offer_followups WHERE offer_id = ? ORDER BY id')
    .all(offerId) as OfferFollowup[];
}

/** Offers an invoice stands for: billed, and that invoice not withdrawn since. */
export function billedOfferIds(db: Database.Database): Set<number> {
  const rows = db
    .prepare(
      `SELECT DISTINCT b.offer_id FROM offer_followups b
       WHERE b.kind = 'billed' AND NOT EXISTS (
         SELECT 1 FROM offer_followups w WHERE w.offer_id = b.offer_id AND w.kind = 'bill_withdrawn' AND w.reference = b.reference)`,
    )
    .all() as { offer_id: number }[];
  return new Set(rows.map((r) => r.offer_id));
}

export const FOLLOWUP_KINDS = ['ordered', 'billed', 'bill_withdrawn'] as const;

/** Another module reports what it made of an offer. A repeat changes nothing. */
export function recordFollowup(
  db: Database.Database,
  offerNumber: string,
  input: { kind: OfferFollowup['kind']; reference: string; actor: string; at?: string },
): OfferFollowup[] {
  const offer = db.prepare('SELECT id FROM offers WHERE number = ?').get(offerNumber) as { id: number } | undefined;
  if (!offer) throw new DomainError(404, 'Offer not found');
  db.prepare('INSERT OR IGNORE INTO offer_followups (offer_id, kind, reference, actor, created_at) VALUES (?, ?, ?, ?, ?)').run(
    offer.id,
    input.kind,
    input.reference,
    input.actor,
    input.at ?? nowIso(),
  );
  return followupsOf(db, offer.id);
}

// ── Writes ───────────────────────────────────────────────────────────────

export interface LineInput {
  description: string;
  quantity: number;
  unitPriceCents: number;
  vatRate: number;
  discountPercent: number;
}

export interface OfferInput {
  customerId: number;
  title: string;
  validUntil: string | null;
  intro: string | null;
  terms: string | null;
  lines: LineInput[];
  supersedesId?: number | null;
  createdAt?: string;
}

function writeLines(db: Database.Database, offerId: number, lines: LineInput[]): void {
  const insert = db.prepare(
    `INSERT INTO offer_lines (offer_id, position, description, quantity, unit_price_cents, vat_rate, discount_percent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, i) => {
    insert.run(
      offerId,
      i + 1,
      line.description,
      line.quantity,
      line.unitPriceCents,
      line.vatRate,
      line.discountPercent,
    );
  });
}

function addEvent(
  db: Database.Database,
  offerId: number,
  event: OfferEvent['event'],
  actor: string,
  note: string | null,
  at: string,
): void {
  db.prepare(
    'INSERT INTO offer_events (offer_id, event, actor, note, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(offerId, event, actor, note, at);
}

/** Create a draft. Drafts have NO number — numbering happens at finalization. */
/** `actor` is the person creating it (rule 4) — there is no default to fall back on. */
export function createDraft(db: Database.Database, input: OfferInput, actor: string): number {
  getCustomer(db, input.customerId);
  const at = input.createdAt ?? nowIso();
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO offers (customer_id, title, status, valid_until, intro, terms, supersedes_id, created_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.customerId,
        input.title,
        input.validUntil,
        input.intro,
        input.terms,
        input.supersedesId ?? null,
        at,
      );
    const offerId = Number(info.lastInsertRowid);
    writeLines(db, offerId, input.lines);
    addEvent(db, offerId, 'created', actor, null, at);
    return offerId;
  })();
}

/** Replace a draft's fields and lines. Sent (and beyond) offers are immutable → 409. */
export function updateDraft(db: Database.Database, id: number, input: OfferInput): void {
  const offer = getOffer(db, id);
  if (offer.status !== 'draft') {
    throw new DomainError(
      409,
      `Sent offers are immutable — create a revision of ${offer.number} instead of editing it`,
    );
  }
  getCustomer(db, input.customerId);
  db.transaction(() => {
    db.prepare(
      'UPDATE offers SET customer_id = ?, title = ?, valid_until = ?, intro = ?, terms = ? WHERE id = ?',
    ).run(input.customerId, input.title, input.validUntil, input.intro, input.terms, id);
    db.prepare('DELETE FROM offer_lines WHERE offer_id = ?').run(id);
    writeLines(db, id, input.lines);
  })();
}

/**
 * Drafts can be deleted (they have no number, so no gap). Anything else → 409.
 * A revision given up leaves the offer it was to replace as it is: sent.
 */
export function deleteDraft(db: Database.Database, id: number, opts: { actor: string; at?: string }): void {
  const offer = getOffer(db, id);
  if (offer.status !== 'draft') {
    throw new DomainError(
      409,
      `Only drafts can be deleted — ${offer.number} keeps its number (withdraw it instead)`,
    );
  }
  db.transaction(() => {
    db.prepare('DELETE FROM offers WHERE id = ?').run(id);
    if (offer.supersedes_id !== null) addEvent(db, offer.supersedes_id, 'revised', opts.actor, msg('Revision given up'), opts.at ?? nowIso());
  })();
}

export interface FinalizeOptions {
  /** The date the offer is sent (its number year comes from here). Defaults to today. */
  sentDate?: string;
  /** Timestamp recorded on sent_at and the "sent" event. Defaults to noon of sentDate. */
  at?: string;
  /** The person sending it (rule 4). */
  actor: string;
  /** Our letterhead as it is today, kept with the offer (server/pdf.ts). */
  sender?: object;
}

/**
 * Finalize ("send") a draft: assign the next gapless sequential number
 * for the sent-year and flip to `sent` — atomically, in ONE transaction.
 * The per-year counter row is the single source of numbers; because the
 * read-increment-assign happens inside a SQLite transaction (and
 * better-sqlite3 serializes writes), two finalizations can never draw
 * the same number and no number is ever skipped.
 *
 * With it the recipient, our own letterhead and the language are fixed, and an offer this one
 * revises is superseded: only now does the customer hold something newer.
 */
export function finalizeOffer(
  db: Database.Database,
  id: number,
  opts: FinalizeOptions,
): { number: string; sent_at: string } {
  const offer = getOffer(db, id);
  if (offer.status !== 'draft') {
    throw new DomainError(409, `Only drafts can be sent (status: ${offer.status})`);
  }
  if (offer.valid_until === null) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'valid_until', message: 'A validity date is required before an offer can be sent' },
    ]);
  }
  const sentDate = opts.sentDate ?? todayIso();
  if (offer.valid_until < sentDate) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'valid_until', message: `The offer would be expired when it arrives (valid until ${offer.valid_until}) — set a later date` },
    ]);
  }
  const revised = offer.supersedes_id === null ? null : getOffer(db, offer.supersedes_id);
  // The customer could take the offer they had while the revision was written.
  if (revised?.status === 'accepted') {
    throw new DomainError(409, `${revised.number} was accepted meanwhile — a second offer for the same work could be accepted too. Delete this revision, or create a new offer for what changed`);
  }
  const lineCount = db
    .prepare('SELECT COUNT(*) AS c FROM offer_lines WHERE offer_id = ?')
    .get(id) as { c: number };
  if (lineCount.c === 0) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'lines', message: 'An offer needs at least one line item before it can be sent' },
    ]);
  }

  const year = Number(sentDate.slice(0, 4));
  const at = opts.at ?? `${sentDate}T12:00:00Z`;

  return db.transaction(() => {
    const counter = db
      .prepare(
        `INSERT INTO offer_counters (year, last_seq) VALUES (?, 1)
         ON CONFLICT (year) DO UPDATE SET last_seq = last_seq + 1
         RETURNING last_seq`,
      )
      .get(year) as { last_seq: number };
    const number = `OFF-${year}-${String(counter.last_seq).padStart(4, '0')}`;
    db.prepare("UPDATE offers SET number = ?, status = 'sent', sent_at = ?, recipient = ?, sender = ?, language = ? WHERE id = ?").run(
      number,
      at,
      JSON.stringify(recipientOf(db, offer)),
      opts.sender ? JSON.stringify(opts.sender) : null,
      houseLanguage(),
      id,
    );
    addEvent(db, id, 'sent', opts.actor, null, at);
    // A rejected or withdrawn one keeps saying so.
    if (revised?.status === 'sent') {
      db.prepare("UPDATE offers SET status = 'superseded' WHERE id = ?").run(revised.id);
      addEvent(db, revised.id, 'superseded', opts.actor, msg(`Replaced by ${number}`), at);
    }
    return { number, sent_at: at };
  })();
}

/**
 * Withdraw a sent offer before the customer decides. The number is kept
 * forever — withdrawal is a status plus an audit event, never a deletion.
 */
export function withdrawOffer(
  db: Database.Database,
  id: number,
  reason: string | null,
  opts: { actor: string; at?: string; today?: string },
): void {
  const offer = getOffer(db, id);
  const today = opts.today ?? todayIso();
  const status = derivedStatus(offer.status, offer.valid_until, today);
  if (offer.status !== 'sent') {
    throw new DomainError(409, `Only a sent offer can be withdrawn (status: ${status})`);
  }
  const at = opts.at ?? nowIso();
  db.transaction(() => {
    db.prepare("UPDATE offers SET status = 'withdrawn' WHERE id = ?").run(id);
    addEvent(db, id, 'withdrawn', opts.actor, reason, at);
  })();
}

export interface DecisionOptions {
  /** The person deciding, or 'customer' on the public link (rule 4). */
  actor: string;
  note?: string | null;
  at?: string;
  today?: string;
}

/**
 * Accept or reject a sent offer. This is the shared path for both the
 * admin API and the public acceptance link. Only an offer that is
 * currently `sent` and NOT expired can be decided; an expired or already
 * decided offer is a 409. The decision writes an append-only event and
 * flips the stored status.
 */
export function decideOffer(
  db: Database.Database,
  id: number,
  decision: 'accepted' | 'rejected',
  opts: DecisionOptions,
): void {
  const offer = getOffer(db, id);
  const today = opts.today ?? todayIso();
  const status = derivedStatus(offer.status, offer.valid_until, today);
  if (status === 'expired') {
    throw new DomainError(
      409,
      decision === 'accepted'
        ? `This offer expired on ${offer.valid_until} and can no longer be accepted`
        : `This offer expired on ${offer.valid_until} and can no longer be rejected`,
    );
  }
  if (offer.status !== 'sent') {
    throw new DomainError(409, decision === 'accepted' ? `Only a sent offer can be accepted (status: ${status})` : `Only a sent offer can be rejected (status: ${status})`);
  }
  const at = opts.at ?? nowIso();
  // Both or neither: an accepted offer without the event has nobody who accepted it.
  db.transaction(() => {
    db.prepare('UPDATE offers SET status = ? WHERE id = ?').run(decision, id);
    addEvent(db, id, decision, opts.actor, opts.note ?? null, at);
  })();
}

/**
 * Create a revision of a numbered offer. The revision is a fresh DRAFT
 * that copies the offer's content and points back at the original through
 * `supersedes_id`. The original stays as it is — the customer holds it and may
 * accept it — until the revision is sent (finalizeOffer). The chain is
 * append-only — an already-superseded offer cannot be revised again, and there
 * is one draft revision at a time.
 *
 * A validity date that has passed is not copied: the revision needs a new one.
 */
export function reviseOffer(
  db: Database.Database,
  id: number,
  opts: { actor: string; at?: string; today?: string },
): number {
  const offer = getOffer(db, id);
  if (offer.status === 'draft') {
    throw new DomainError(409, 'Drafts are still editable — no revision needed');
  }
  if (offer.status === 'superseded') {
    throw new DomainError(409, `${offer.number} was already revised`);
  }
  if (offer.status === 'withdrawn') {
    throw new DomainError(409, `${offer.number} was withdrawn and cannot be revised`);
  }
  // A decided offer is final. Revising an accepted one flipped it to
  // `superseded`, and its revision could be accepted and invoiced again — the
  // same work billed twice. Only a sent offer (an expired one included: the
  // customer may still want it, at a new date) is revised.
  if (offer.status !== 'sent') {
    throw new DomainError(409, `${offer.number} was ${offer.status} and cannot be revised — create a new offer instead`);
  }
  if (revisionDraftOf(db, offer.id) !== null) {
    throw new DomainError(409, `A revision of ${offer.number} is already in preparation — edit, send or delete that one`);
  }
  const at = opts.at ?? nowIso();
  const lines = offerLines(db, offer.id);
  const validUntil = offer.valid_until !== null && offer.valid_until >= (opts.today ?? todayIso()) ? offer.valid_until : null;

  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO offers (customer_id, title, status, valid_until, intro, terms, supersedes_id, created_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`,
      )
      .run(offer.customer_id, offer.title, validUntil, offer.intro, offer.terms, offer.id, at);
    const newId = Number(info.lastInsertRowid);
    writeLines(
      db,
      newId,
      lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unitPriceCents: l.unit_price_cents,
        vatRate: l.vat_rate,
        discountPercent: l.discount_percent,
      })),
    );
    addEvent(db, newId, 'created', opts.actor, msg(`Revision of ${offer.number}`), at);
    addEvent(db, offer.id, 'revised', opts.actor, msg('Revision in preparation'), at);
    return newId;
  })();
}
