import type Database from 'better-sqlite3';
import { claimRecipient, readExpenseSettings } from './expenses.js';
import { day, t } from './language.js';
import type { PlatformHooks } from './platform.js';
import { claimTitle } from '../shared/claim-title.js';

/**
 * What the expense routes ask of the Platform Services: mail through PS-03,
 * opt-in — with NOTIFICATION_URL unset nothing leaves the module. Receipts
 * are read from their till code or typed, never sent to a model: a receipt
 * photo stays here, as the receipt.
 */

export const fmtEuro = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;

/** A mail to one of the people here, in the language of the company (server/language.ts). */
export const letter = (name: string, text: string): string => `${t('Hello {name},', { name })}\n\n${text}`;

/** Best-effort: a mail that does not go out never undoes the decision. */
export async function sendExpenseMail(db: Database.Database, platform: PlatformHooks, to: string, subject: string, text: string, key: string): Promise<void> {
  if (!platform.notificationConfigured || !platform.notify) return;
  try {
    await platform.notify({ channel: readExpenseSettings(db).channel, to, subject, body: text, idempotencyKey: key });
  } catch (err) {
    console.warn('[mod-11] expense notification failed:', err);
  }
}

export async function tellEmployee(db: Database.Database, platform: PlatformHooks, claimId: number, step: 'approved' | 'rejected' | 'paid' | 'returned'): Promise<void> {
  if (!readExpenseSettings(db).notify_employee) return;
  const r = claimRecipient(db, claimId);
  if (!r.email) return;
  const claim = { title: claimTitle(r.title, t, day), amount: fmtEuro(r.total_cents) };
  const { subject, text } = {
    approved: {
      subject: t('Your expense claim {number} is approved', { number: r.number }),
      text: t('your claim "{title}" ({amount}) is approved and will be paid out.', claim),
    },
    rejected: {
      subject: t('Your expense claim {number} was returned', { number: r.number }),
      text: `${t('your claim "{title}" ({amount}) was returned: {reason}', { ...claim, reason: r.note })}\n\n${t('Its items are free again — correct them and submit them anew.')}`,
    },
    returned: {
      subject: t('The payment of your expense claim {number} came back', { number: r.number }),
      text: t('the bank did not carry out the transfer for your claim "{title}" ({amount}). It will be paid again — please check the bank account you have on file.', claim),
    },
    paid: {
      subject: t('Your expense claim {number} is paid', { number: r.number }),
      text: t('your claim "{title}" ({amount}) is paid.', claim),
    },
  }[step];
  // Paid, returned and paid again are three messages: each names its own event,
  // or the second "is paid" would be dropped as a repeat of the first.
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM expense_claim_events WHERE claim_id = ? AND type = 'payment_returned'").get(claimId) as { n: number };
  await sendExpenseMail(db, platform, r.email, subject, letter(r.name, text), `mod-11:expense-claim:${r.number}:${step}${n > 0 ? `:${n}` : ''}`);
}
