import type Database from 'better-sqlite3';
import type { ErasedCounts } from '../shared/types.js';
import { attachmentKey } from './platform.js';
import { deriveState, DomainError, eventsOf, likeTerm } from './tickets.js';

/**
 * Take a requester out of the help desk (GDPR Art. 17): everything filed under
 * one email address.
 *
 * On their own tickets ALL free text goes, the agents' words included: a reply
 * begins with "Dear Ms …", an internal note says who called. Telling the
 * sentences that name the person from those that do not is nothing a program
 * can promise. What stays is the skeleton — reference, times, status and
 * priority changes, who worked on it, the score of a rating — because the
 * response times and the satisfaction figures are folded from it on every read.
 *
 * On somebody else's ticket only what this person wrote goes (a mail kept as
 * an internal note, server/mailbox.ts), with its files.
 *
 * Nothing goes while a ticket of theirs is still worked on. An erased ticket
 * takes no reply, so whatever they were waiting for would be dropped without
 * a word; and erasing only the others would leave the person here behind an
 * answer that sounds as if they were gone.
 *
 * With `dryRun` it only says what it would do.
 */
export const ERASED = '(erased)';

export interface EraseOptions {
  actor: string;
  at: string;
  dryRun: boolean;
  /** PS-06 has copies of the files: note them down for deletion (server/file-copies.ts). */
  copies: boolean;
  /** What stands for a Message-ID afterwards (server/tokens.ts: seenMailKey). */
  seenKey: (dedupeKey: string) => string;
}

export function eraseRequester(db: Database.Database, email: string, opts: EraseOptions): ErasedCounts {
  return db.transaction((): ErasedCounts => {
    // By the address the ticket answers to, or the one its first mail came from (Reply-To names another).
    const own = db
      .prepare(
        `SELECT t.id, t.ref, t.created_at FROM tickets t
          WHERE t.erased_at IS NULL AND (t.requester_email = @email COLLATE NOCASE
             OR EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.type = 'created' AND e.actor_type = 'requester' AND e.actor = @email COLLATE NOCASE))
          ORDER BY t.id`,
      )
      .all({ email }) as { id: number; ref: string; created_at: string }[];
    const states = own.map((t) => ({ ...t, ...deriveState(eventsOf(db, t.id), t.created_at) }));
    const refs = own.map((t) => t.ref);

    const p = { email, own: JSON.stringify(own.map((t) => t.id)), refs: JSON.stringify(refs), like: likeTerm(email) };
    const OWN = 'IN (SELECT value FROM json_each(@own))';
    /** Events to be emptied: every one on their tickets, and their own anywhere else. */
    const THEIRS = `(e.ticket_id ${OWN} OR (e.actor = @email COLLATE NOCASE AND e.actor_type <> 'agent'))`;
    const count = (sql: string): number => (db.prepare(sql).get(p) as { n: number }).n;

    const files = db
      .prepare(`SELECT a.id, t.ref, a.filename FROM attachments a JOIN ticket_events e ON e.id = a.event_id JOIN tickets t ON t.id = a.ticket_id WHERE ${THEIRS} ORDER BY a.id`)
      .all(p) as { id: number; ref: string; filename: string }[];
    const mails = db
      .prepare(
        `SELECT id, dedupe_key FROM mail_ingests
          WHERE dedupe_key NOT LIKE 'erased:%' AND (from_address = @email COLLATE NOCASE OR ticket_ref IN (SELECT value FROM json_each(@refs)))`,
      )
      .all(p) as { id: number; dedupe_key: string }[];

    const report: ErasedCounts = {
      open: states.filter((t) => t.status !== 'resolved' && t.status !== 'closed').map((t) => t.ref),
      tickets: refs,
      messages: count(`SELECT COUNT(*) AS n FROM ticket_events e WHERE e.type = 'comment' AND ${THEIRS}`),
      attachments: files.length,
      ratings: count(`SELECT COUNT(*) AS n FROM csat_ratings WHERE comment IS NOT NULL AND ticket_id ${OWN}`),
      mails: mails.length,
      by_mail: mails.length > 0 || states.some((t) => t.channel === 'email'),
      other_tickets: (
        db.prepare(`SELECT DISTINCT t.ref FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE ${THEIRS} AND e.ticket_id NOT ${OWN} ORDER BY t.id`).all(p) as { ref: string }[]
      ).map((r) => r.ref),
      // What another requester or an agent wrote about them stays: it belongs to that other matter.
      still_named: (
        db
          .prepare(
            `SELECT t.ref FROM tickets t WHERE t.id NOT ${OWN} AND (t.subject LIKE @like ESCAPE '\\' OR t.body LIKE @like ESCAPE '\\'
                OR EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.type = 'comment' AND NOT ${THEIRS} AND e.payload LIKE @like ESCAPE '\\'))
              ORDER BY t.id`,
          )
          .all(p) as { ref: string }[]
      ).map((r) => r.ref),
    };
    if (opts.dryRun) return report;
    if (report.open.length > 0) throw new DomainError(409, `Still being worked on: ${report.open.join(', ')}. Resolve or close first, then erase.`);

    db.prepare(
      `UPDATE tickets SET requester_name = '${ERASED}', requester_email = '${ERASED}', subject = '${ERASED}', body = '${ERASED}',
              erased_at = @at, erased_by = @actor WHERE id ${OWN}`,
    ).run({ ...p, at: opts.at, actor: opts.actor });
    // `AS e` so that THEIRS reads the same here as in the counts above.
    db.prepare(`UPDATE ticket_events AS e SET payload = json_replace(payload, '$.body', '${ERASED}', '$.other_sender', '${ERASED}') WHERE e.type = 'comment' AND ${THEIRS}`).run(p);
    const copy = db.prepare('INSERT OR IGNORE INTO files_to_delete (object_key, since) VALUES (?, ?)');
    const drop = db.prepare('DELETE FROM attachments WHERE id = ?');
    for (const f of files) {
      if (opts.copies) copy.run(attachmentKey(f.ref, f.id, f.filename), opts.at);
      drop.run(f.id);
    }
    db.prepare(`UPDATE csat_ratings SET comment = NULL WHERE ticket_id ${OWN}`).run(p);
    const mail = db.prepare(`UPDATE mail_ingests SET dedupe_key = ?, message_id = NULL, from_address = NULL, subject = '${ERASED}', reason = NULL WHERE id = ?`);
    for (const m of mails) mail.run(opts.seenKey(m.dedupe_key), m.id);
    // Last: until here the address is what finds the events. An agent's name on their work stays.
    db.prepare(`UPDATE ticket_events AS e SET actor = '${ERASED}' WHERE e.actor_type <> 'agent' AND ${THEIRS}`).run(p);
    return report;
  })();
}
