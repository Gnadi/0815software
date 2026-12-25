import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import type { InboxItem } from '../shared/summary.js';
import type { People } from './people.js';
import { consume } from './watch.js';
import { mayAct } from './inbox.js';
import { listBills } from './bills.js';
import { readMailboxSettings } from './bill-mailbox.js';
import { waitingIncoming } from './incoming-documents.js';
import { listInvoices, todayIso } from './invoices.js';
import { businessDate } from './business-date.js';
import { said } from './language.js';

/**
 * What waits for someone in invoicing, and whom which step concerns
 * (docs/NOTIFICATIONS-PLAN.md, MOD-04).
 *
 *  - Waits for someone who may release and pay (`manage`): incoming invoices
 *    the three-way match holds, and payment runs someone ELSE prepared that
 *    have not gone to the bank — a second pair of eyes before money leaves.
 *  - Waits for the accounting desk (`edit`): incoming invoices due within two
 *    days and not yet in a run, outgoing invoices that are overdue, and
 *    supplier invoices from the mailbox nobody has entered yet (one entry
 *    each, with how many).
 *  - Notified: a held incoming invoice and a prepared payment run go to the
 *    `manage` holders in the digest; an incoming invoice due tomorrow, in the
 *    digest of everyone at `edit`.
 *
 * Not here, because this module does not record it: a failed e-invoice
 * delivery (sending is the customer's mail or portal, not ours to watch).
 */

const euro = (cents: number) => `€ ${(cents / 100).toFixed(2).replace('.', ',')}`;

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function collectInbox(db: Database.Database, person: string, level: AccessLevel, today = todayIso()): { count: number; items: InboxItem[] } {
  const items: InboxItem[] = [];
  if (!mayAct(level, 'edit')) return { count: 0, items };
  // Asked of the database, not sorted out here: paid bills stay for good, and
  // every open app asks this every few minutes.
  const bills = listBills(db, { status: 'open' }, today);

  if (mayAct(level, 'manage')) {
    for (const b of bills.filter((x) => x.match.state === 'held')) {
      items.push({ id: `held-${b.id}`, kind: 'approval', title: 'An incoming invoice is held by the three-way match', detail: `${b.creditor_name} · ${b.reference} · ${euro(b.amount_cents)}`, tone: 'warn', at: b.due_date, href: `/#bills?bill=${b.id}` });
    }
    const runs = db
      .prepare('SELECT id, message_id, execution_date, created_by, created_at FROM payment_runs WHERE executed_at IS NULL AND discarded_at IS NULL ORDER BY created_at')
      .all() as { id: number; message_id: string; execution_date: string; created_by: string | null; created_at: string }[];
    for (const r of runs.filter((x) => (x.created_by ?? '').toLowerCase() !== person)) {
      items.push({ id: `run-${r.id}`, kind: 'approval', title: 'A payment run waits to go to the bank', detail: `${r.message_id} · execution ${r.execution_date}`, tone: 'neutral', at: r.created_at, href: `/#run?id=${r.id}` });
    }
  }

  const soon = addDays(today, 2);
  for (const b of bills.filter((x) => x.due_date <= soon)) {
    items.push({ id: `due-${b.id}`, kind: 'due', title: b.overdue ? 'An incoming invoice is overdue' : 'An incoming invoice is due', detail: `${b.creditor_name} · ${b.reference} · ${euro(b.amount_cents)} · due ${b.due_date}`, tone: b.overdue ? 'bad' : 'warn', at: b.due_date, href: `/#bills?bill=${b.id}` });
  }
  const overdue = listInvoices(db, { overdueOnly: true }, today);
  if (overdue.length > 0) {
    const amount = euro(overdue.reduce((s, i) => s + i.open_cents, 0));
    items.push({ id: 'overdue-invoices', kind: 'due', title: overdue.length === 1 ? 'An invoice is overdue' : `${overdue.length} invoices are overdue`, detail: `${amount} open`, tone: 'bad', at: null, href: '/#invoices?status=overdue' });
  }
  const incoming = waitingIncoming(db);
  if (incoming.count > 0) {
    // What nobody enters is deleted in the end (server/incoming-documents.ts): said in time.
    const deleted = addDays(incoming.oldest!.slice(0, 10), readMailboxSettings(db).retention_days);
    const soonGone = deleted <= addDays(today, 14);
    items.push({
      id: 'incoming-documents',
      kind: 'due',
      title: incoming.count === 1 ? 'A supplier invoice waits to be entered' : `${incoming.count} supplier invoices wait to be entered`,
      detail: soonGone ? `the oldest is deleted on ${deleted}` : 'received by mail',
      tone: soonGone ? 'bad' : 'warn',
      at: incoming.oldest,
      href: '/#bills',
    });
  }
  return { count: items.length, items };
}

export function watchInvoicing(db: Database.Database, people: People, nowMs: number): void {
  consume<{ id: number; bill_id: number; result: string; message: string; actor: string }>(db, 'bill_match_checks', 'bill_match_checks', (c) => {
    if (c.result === 'matched') return;
    const b = db.prepare('SELECT b.reference, b.amount_cents, c.name FROM bills b JOIN creditors c ON c.id = b.creditor_id WHERE b.id = ?').get(c.bill_id) as {
      reference: string;
      amount_cents: number;
      name: string;
    };
    people.notify({ kind: 'bill-held', category: 'approvals', urgency: 'digest', holders: 'manage', title: 'An incoming invoice is held by the three-way match', detail: `${b.name} · ${b.reference} · ${euro(b.amount_cents)} · ${said(c.message)}`, href: `/#bills?bill=${c.bill_id}`, key: `held:${c.id}` });
  });

  consume<{ id: number; message_id: string; execution_date: string; created_by: string | null }>(db, 'payment_runs', 'payment_runs', (r) => {
    people.notify({ kind: 'payment-run', category: 'approvals', urgency: 'digest', holders: 'manage', actor: r.created_by, title: 'A payment run waits to go to the bank', detail: `${r.message_id} · execution ${r.execution_date}`, href: `/#run?id=${r.id}`, key: `run:${r.id}` });
  });

  // Due tomorrow and not yet scheduled: once per bill and due date. Tomorrow
  // in the office's zone — the UTC day still says today until 01:00/02:00.
  const today = businessDate(new Date(nowMs));
  const tomorrow = addDays(today, 1);
  for (const b of listBills(db, { status: 'open' }, today).filter((x) => x.due_date <= tomorrow && x.due_date >= today)) {
    people.notify({ kind: 'bill-due', category: 'deadlines', urgency: 'digest', holders: 'edit', title: 'An incoming invoice is due tomorrow', detail: `${b.creditor_name} · ${b.reference} · ${euro(b.amount_cents)}`, href: `/#bills?bill=${b.id}`, key: `due:${b.id}:${b.due_date}` });
  }
}
