import { said, tn } from './i18n';

/**
 * Texts the server puts together from several: `said()` recognises one text,
 * so these take the whole apart where the server joined it.
 */

/** "BT-49: …", "RE-17: …", "Cannot edit this bill: …" — what it is about, and the text after it. */
export function saidAbout(text: string): string {
  // A list names each bill's state in brackets: "SW-17 (scheduled), SW-18 (paid)" (server/bills.ts).
  const whole = said(text.replace(/ \((scheduled|paid|cancelled)\)(?=, |$)/g, (_, state: string) => ` (${said(state)})`));
  const at = text.indexOf(': ');
  return whole !== text || at < 0 ? whole : `${said(text.slice(0, at))}: ${said(text.slice(at + 2))}`;
}

/** Why no payment file can be made: one sentence for the IBAN, one for the BIC (server/bills.ts). */
export const saidAccount = (text: string): string => text.split('. ').map(saidAbout).join('. ');

/** What a mail brought and was not taken: "logo.png (a picture inside the text); …" (server/bill-mailbox.ts). */
export const saidFiles = (text: string): string =>
  text
    .split('; ')
    .map((file) => {
      const whole = saidAbout(file);
      const [, name, why] = /^(.*?) \((.*)\)$/.exec(file) ?? [];
      return whole !== file || name === undefined ? whole : `${said(name)} (${said(why!)})`;
    })
    .join('; ');

/** A verdict of the three-way match: whose order it is, the amounts, and each line that does not match (server/bill-match.ts). */
export const saidMatch = (text: string): string =>
  text
    .split(' · ')
    .map((part) => {
      const [, count, lines] = /^(\d+) lines? do(?:es)? not match: ([^]*)$/.exec(part) ?? [];
      if (lines === undefined) return said(part);
      return `${tn(Number(count), '{n} line does not match', '{n} lines do not match')}: ${lines.split('; ').map(said).join('; ')}`;
    })
    .join(' · ');
