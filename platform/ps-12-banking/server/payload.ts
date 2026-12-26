import { createHash } from 'node:crypto';
import { at, childrenOf, findAll, parse, textOf, type XmlElement } from './ebics/xml.js';
import type { BtfInput, FieldError } from '../shared/types.js';

/**
 * Looking inside the file — as little as possible, and no less.
 *
 * This service is deliberately payload-agnostic: a caller hands over bytes and
 * a BTF, and nothing here knows what an invoice is. But two of its promises
 * cannot be kept on opaque bytes:
 *
 * - **"A payment file is submitted at most once."** That needs the file's own
 *   identity, which for an ISO 20022 message is its `MsgId` — the same value
 *   the bank uses for its duplicate check.
 * - **"Ceilings hold."** At signature class E a module's service token is
 *   enough to move money, so the amount and the transfer count have to be known
 *   *before* anything is signed, and they live inside the file.
 *
 * So the compromise is narrow and stated: when the BTF says the message is
 * `pain.001` (credit transfers) or `pain.008` (direct debits), this file reads
 * exactly four things out of it — MsgId, number of transactions, total,
 * currency. The count and the total are COUNTED and ADDED
 * from the transactions themselves, never taken from the header: `NbOfTxs` and
 * `CtrlSum` are the file's claims about itself, and a ceiling checked against
 * a claim is no ceiling. Anything else stays opaque, and its
 * identity falls back to the SHA-256 of the bytes, which is a perfectly good
 * answer to "have I sent this before?".
 *
 * It reads. It never rewrites: the bytes that get signed are the bytes the
 * caller supplied, unchanged.
 */

/** What could be learned about a payload. Nulls are honest, not failures. */
export interface PayloadFacts {
  /** The file's identity: its MsgId, or `sha256:<hex>` when it has none. */
  msgId: string;
  /** SHA-256 of exactly the bytes that will be signed. */
  sha256: string;
  /** Sum of every transaction's InstdAmt in minor units; null when one is unreadable. */
  amountMinor: number | null;
  /** Number of transactions actually in the file. */
  txCount: number | null;
  /** Number of payment blocks (`PmtInf`) — what one block's status speaks for depends on it. */
  blocks: number;
  /**
   * Where the file's stated `NbOfTxs`/`CtrlSum` (group header or payment
   * block) disagree with what it holds. Not empty means the file misstates
   * itself, and `checkCeilings` refuses it.
   */
  mismatches: string[];
  currency: string | null;
  /**
   * How many distinct currencies the file's amounts are in.
   *
   * More than one means `CtrlSum` is a sum of unlike things, so comparing it
   * against a single-currency ceiling is meaningless — see `checkCeilings`.
   */
  currencyCount: number;
  /** True when this was read as an ISO 20022 message rather than as bytes. */
  inspected: boolean;
  /** What the transactions are, for a message a human reads; null when opaque. */
  noun: 'transfers' | 'direct debits' | null;
}

const PAIN_NS_PREFIX = 'urn:iso:std:iso:20022:tech:xsd:';

/**
 * Where the two payment initiations keep what is measured.
 *
 * The shapes differ in one place that matters: a credit transfer wraps its
 * amount in `Amt` (which may instead hold an `EqvtAmt`), a direct debit carries
 * `InstdAmt` directly on the transaction. Reading a pain.008 by the pain.001
 * path finds no amounts at all, which is why every direct debit used to be
 * refused as unreadable.
 */
const PAIN_MESSAGES = {
  'pain.001': { document: 'CstmrCdtTrfInitn', transaction: 'CdtTrfTxInf', amount: ['Amt', 'InstdAmt'], noun: 'transfers' },
  'pain.008': { document: 'CstmrDrctDbtInitn', transaction: 'DrctDbtTxInf', amount: ['InstdAmt'], noun: 'direct debits' },
} as const;

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Read what can be read.
 *
 * Never throws on a malformed payload: a file this cannot parse is simply
 * opaque, and the *bank* is the authority on whether it is valid. Refusing here
 * would mean this service second-guessing an ISO 20022 schema it does not ship
 * — and being wrong about it would block a payment that was fine.
 */
export function inspectPayload(payload: Buffer, btf: BtfInput): PayloadFacts {
  const sha256 = sha256Hex(payload);
  const opaque: PayloadFacts = {
    msgId: `sha256:${sha256}`,
    sha256,
    amountMinor: null,
    txCount: null,
    blocks: 1,
    currency: null,
    currencyCount: 0,
    mismatches: [],
    inspected: false,
    noun: null,
  };

  const name = btf.msg_name.toLowerCase();
  const shape = name.startsWith('pain.001')
    ? PAIN_MESSAGES['pain.001']
    : name.startsWith('pain.008')
      ? PAIN_MESSAGES['pain.008']
      : null;
  if (shape === null) return opaque;

  let root;
  try {
    root = parse(payload.toString('utf8'));
  } catch {
    return opaque;
  }
  if (root.uri === null || !root.uri.startsWith(PAIN_NS_PREFIX)) return opaque;

  const ns = root.uri;
  // A document of the other kind than the BTF names has no such element and
  // stays opaque — refused when ceilings are set, rather than measured by the
  // wrong rules.
  const document = at(root, ns, shape.document);
  const header = document === null ? null : at(document, ns, 'GrpHdr');
  if (document === null || header === null) return opaque;

  const msgId = textOf(at(header, ns, 'MsgId')).trim();

  // The currency is on the amounts, not the header. Both the value and the
  // COUNT are carried out: `checkCeilings` refuses a file that mixes them,
  // which needs to know there was more than one — a single `currency: null`
  // cannot tell "mixed" from "none stated".
  const amounts = findAll(root, (node) => node.uri === ns && node.local === 'InstdAmt');
  const currencies = new Set(
    amounts.map((node) => node.attrs.find((a) => a.local === 'Ccy')?.value ?? '').filter((c) => c !== ''),
  );

  // Count and add the transactions themselves. A header of `CtrlSum 1.00`
  // over five hundred large transfers passed the ceiling while the header was
  // the only thing read; the bank books the transactions, so they are what
  // gets measured. One unreadable amount (an EqvtAmt, three decimals) makes
  // the total unknown rather than quietly smaller.
  const mismatches: string[] = [];
  let txCount = 0;
  let amountMinor: number | null = 0;
  const blocks = childrenOf(document, ns, 'PmtInf');
  for (const block of blocks) {
    const { count, total } = tally(childrenOf(block, ns, shape.transaction), ns, shape.amount);
    const label = `payment block ${textOf(at(block, ns, 'PmtInfId')).trim() || '(no PmtInfId)'}`;
    compareStated(block, ns, label, count, total, mismatches);
    txCount += count;
    amountMinor = amountMinor === null || total === null ? null : amountMinor + total;
  }
  if (amountMinor !== null && !Number.isSafeInteger(amountMinor)) amountMinor = null;
  compareStated(header, ns, 'the group header', txCount, amountMinor, mismatches);

  return {
    msgId: msgId === '' ? `sha256:${sha256}` : msgId,
    sha256,
    amountMinor,
    txCount,
    blocks: blocks.length,
    currency: currencies.size === 1 ? [...currencies][0]! : null,
    currencyCount: currencies.size,
    mismatches,
    inspected: true,
    noun: shape.noun,
  };
}

function tally(
  transactions: XmlElement[],
  ns: string,
  path: readonly string[],
): { count: number; total: number | null } {
  let total: number | null = 0;
  for (const tx of transactions) {
    const amount = parseDecimalToMinor(textOf(at(tx, ns, ...path)));
    total = total === null || amount === null ? null : total + amount;
  }
  return { count: transactions.length, total };
}

/**
 * Hold a stated `NbOfTxs`/`CtrlSum` against what was counted. Both are
 * optional in a payment block, so an absent one is not a mismatch — but a
 * present one that disagrees, or cannot be read, is.
 */
function compareStated(
  node: XmlElement,
  ns: string,
  label: string,
  count: number,
  total: number | null,
  mismatches: string[],
): void {
  const nbOfTxs = at(node, ns, 'NbOfTxs');
  if (nbOfTxs !== null) {
    const stated = textOf(nbOfTxs).trim();
    if (!/^\d+$/.test(stated) || Number.parseInt(stated, 10) !== count) {
      mismatches.push(`${label} states NbOfTxs ${stated} but holds ${count} transactions`);
    }
  }
  const ctrlSum = at(node, ns, 'CtrlSum');
  // With an unreadable amount there is nothing to compare against; the null
  // total is refused on its own in `checkCeilings`.
  if (ctrlSum !== null && total !== null) {
    const stated = textOf(ctrlSum).trim();
    if (parseDecimalToMinor(stated) !== total) {
      mismatches.push(`${label} states CtrlSum ${stated} but its transactions add up to ${formatMinor(total)}`);
    }
  }
}

/**
 * "1234.56" → 123456.
 *
 * Parsed as digits rather than through `Number`, because the whole point of
 * this value is to be compared against a ceiling: a float that rounds
 * 999999.995 into 999999.99 would let a payment through by a cent, and a file
 * with more precision than the scheme allows should be refused, not truncated.
 */
export function parseDecimalToMinor(value: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (match === null) return null;
  const minor = `${match[1]}${(match[2] ?? '').padEnd(2, '0')}`;
  const parsed = Number.parseInt(minor, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface Ceilings {
  maxAmountMinor: number;
  maxTransfers: number;
}

/**
 * The last check before anything is signed.
 *
 * At signature class E a signed order is money gone, and the credential that
 * reaches this service is a *module's* service token — so the limits are
 * enforced here, on the server, rather than trusted to the caller.
 *
 * An UNREADABLE payload is refused when ceilings are set, and that is
 * deliberate: "I could not tell how much this is" is not a reason to send it.
 * The caller's way out is a BTF that names what the file is.
 *
 * A direct debit file is held to the SAME two limits as a transfer file. Its
 * money flows in, but the signature still authorises it: a leaked module token
 * collecting an unbounded sum from the creditor's customers costs returns,
 * eight weeks of refund claims and the creditor identifier's standing. A
 * connection's ceiling is "the most one signed file may move", either way.
 */
export function checkCeilings(facts: PayloadFacts, ceilings: Ceilings): FieldError[] {
  const problems: FieldError[] = [];

  if (!facts.inspected) {
    problems.push({
      field: 'payload_base64',
      message:
        'this payload could not be read as the message its BTF names, so its amount cannot be checked ' +
        'against this connection’s limits',
    });
    return problems;
  }

  // A file whose header disagrees with its own transactions is refused
  // outright: which of the two numbers the bank honours is not something to
  // find out after signing.
  for (const mismatch of facts.mismatches) problems.push({ field: 'payload_base64', message: mismatch });

  if (facts.amountMinor === null) {
    problems.push({
      field: 'payload_base64',
      message: 'a transaction amount in the file could not be read, so its total cannot be checked against the limit',
    });
  } else if (facts.amountMinor > ceilings.maxAmountMinor) {
    problems.push({
      field: 'payload_base64',
      message: `the file totals ${formatMinor(facts.amountMinor)} which is over this connection’s limit of ${formatMinor(ceilings.maxAmountMinor)}`,
    });
  }

  // A control sum that adds euros to francs is not a number a ceiling can be
  // compared against. The comment above `currency` used to promise this check
  // and nothing performed it, so a mixed-currency file was measured against a
  // single-currency limit.
  if (facts.currencyCount > 1) {
    problems.push({
      field: 'payload_base64',
      message:
        'this file mixes currencies, so its control sum cannot be checked against a limit — ' +
        'send one file per currency',
    });
  }

  if (facts.txCount === null || facts.txCount === 0) {
    problems.push({ field: 'payload_base64', message: 'the file holds no transactions' });
  } else if (facts.txCount > ceilings.maxTransfers) {
    problems.push({
      field: 'payload_base64',
      message: `the file holds ${facts.txCount} ${facts.noun ?? 'transactions'}, over this connection’s limit of ${ceilings.maxTransfers}`,
    });
  }

  return problems;
}

/** Minor units as a decimal string, for a message a human reads. */
export function formatMinor(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
