import { at, findAll, parse, textOf, type XmlElement } from './ebics/xml.js';

/**
 * Reading what the bank sent back about a payment.
 *
 * The same posture as `payload.ts` on the way out: read as little as possible,
 * and never rewrite. A `pain.002` payment status report is the one download
 * whose contents this service has to understand, because it is the answer to
 * "did that file go through?" — the question MOD-04 asks and cannot answer
 * from anything it holds.
 *
 * A `camt.053` statement is deliberately NOT parsed here. It is an account
 * statement, not an answer about an order, and matching bookings to invoices
 * is a module's business (receivables reconciliation, MOD-04's other
 * direction). This service stores it whole and hands it over; inventing a
 * booking model here would be the read-model service this repository decided
 * not to build.
 *
 * Everything below returns what it could read. A file it cannot parse yields
 * no reports rather than an exception: the bytes are already stored, the bank
 * is the authority on their validity, and refusing to store a file we could
 * not parse would lose the one copy we are ever offered.
 */

const PAIN_NS_PREFIX = 'urn:iso:std:iso:20022:tech:xsd:';

/** One payment's fate, as a pain.002 states it. */
export interface StatusReport {
  /** What the status is about: the whole file, one payment block, one transfer. */
  level: 'group' | 'block' | 'tx';
  /** Which transfer, at `tx` level — the caller's own EndToEndId. */
  endToEndId: string | null;
  /** The original pain.001 `MsgId` this is about, when the file names one. */
  msgId: string | null;
  /**
   * The ISO 20022 status code. The ones that matter here:
   *
   *   ACCP / ACTC / ACSP  accepted, in progress — not yet money moved
   *   ACSC                settlement completed — the money moved
   *   RJCT                rejected
   *   PDNG                pending
   *
   * Passed through rather than translated, for the same reason `codes.ts`
   * stops at three EBICS codes: a confidently-worded wrong meaning next to a
   * payment is worse than no meaning.
   */
  statusCode: string;
  reasonCode: string | null;
  reason: string | null;
}

/** True when the BTF says this download is a payment status report. */
export function isStatusReport(msgName: string): boolean {
  return msgName.toLowerCase().startsWith('pain.002');
}

/**
 * Pull the payment statuses out of a pain.002.
 *
 * A report can carry a status for the whole group, for a payment-information
 * block, and for individual transactions. All three are collected, each with
 * the level it was said at: `outcomeOf` must not take one transfer's status
 * for the file's.
 */
export function readStatusReports(content: Buffer): StatusReport[] {
  let root: XmlElement;
  try {
    root = parse(content.toString('utf8'));
  } catch {
    return [];
  }
  if (root.uri === null || !root.uri.startsWith(PAIN_NS_PREFIX)) return [];

  const ns = root.uri;
  const body = at(root, ns, 'CstmrPmtStsRpt');
  if (body === null) return [];

  // The MsgId of the ORIGINAL file, and ONLY that — it is the handle an order
  // was filed under.
  //
  // There used to be a fallback to this report's own `GrpHdr/MsgId`, which is
  // the bank's id for the report and has nothing to do with any order. It
  // matched nothing in the usual case, and on a collision would have applied a
  // stranger's verdict to a real payment. A report that does not name the file
  // it is about is better left unattached: it is still stored, and a human can
  // read it.
  const originalMsgId = nullIfEmpty(textOf(at(body, ns, 'OrgnlGrpInfAndSts', 'OrgnlMsgId')).trim());

  const reports: StatusReport[] = [];
  const push = (node: XmlElement, statusTag: string, level: StatusReport['level']): void => {
    const status = nullIfEmpty(textOf(at(node, ns, statusTag)).trim());
    if (status === null) return;
    const info = at(node, ns, 'StsRsnInf');
    const endToEndId = level === 'tx' ? nullIfEmpty(textOf(at(node, ns, 'OrgnlEndToEndId')).trim()) : null;
    reports.push({
      level,
      // ISO 20022's own word for "there was none"; it names no transfer.
      endToEndId: endToEndId === 'NOTPROVIDED' ? null : endToEndId,
      msgId: originalMsgId,
      statusCode: status,
      reasonCode: info === null ? null : nullIfEmpty(textOf(at(info, ns, 'Rsn', 'Cd')).trim()),
      reason: info === null ? null : nullIfEmpty(textOf(at(info, ns, 'AddtlInf')).trim()),
    });
  };

  const group = at(body, ns, 'OrgnlGrpInfAndSts');
  if (group !== null) push(group, 'GrpSts', 'group');
  for (const block of findAll(body, (n) => n.uri === ns && n.local === 'OrgnlPmtInfAndSts')) {
    push(block, 'PmtInfSts', 'block');
    for (const tx of findAll(block, (n) => n.uri === ns && n.local === 'TxInfAndSts')) {
      push(tx, 'TxSts', 'tx');
    }
  }

  return reports;
}

/** One transfer the bank answered for by name. */
export interface TransferOutcome {
  end_to_end_id: string;
  /** `contested`: the bank has said both settled and rejected about it. */
  status: 'settled' | 'rejected' | 'contested';
  reason_code: string | null;
  reason: string | null;
}

export type ReportVerdict = 'settled' | 'partial' | 'accepted' | 'rejected' | 'contested' | 'pending' | 'unknown';

/** What every report about one order, taken together, says. */
export interface ReportOutcome {
  verdict: ReportVerdict;
  transfers: TransferOutcome[];
  /** The transfers not listed: `settled` once the bank said so for the file, else `open`. */
  others: 'settled' | 'open';
}

/**
 * What the bank's reports mean for the order they are about.
 *
 * A rejection is worth exactly as much as it covers. One bounced transfer in a
 * file of forty used to make the whole order `rejected`, and the module that
 * sent it released all forty bills to be paid again — thirty-nine of them a
 * second time. So a file is `rejected` only when the bank refused all of it;
 * anything in between is `partial`, and the transfers are named one by one.
 *
 * @param batches every report about this order, oldest first, one array per
 *                file the bank sent. Banks may answer transfer by transfer,
 *                over days, so a single file does not tell the whole story.
 */
export function outcomeOf(batches: StatusReport[][], order: { txCount: number | null; blocks: number }): ReportOutcome {
  const transfers = new Map<string, TransferOutcome>();
  let unnamedRejections = 0;
  let others: ReportOutcome['others'] = 'open';
  let wholeRejected = false;
  let partly = false;
  let progress: ReportVerdict = 'unknown';

  for (const batch of batches) {
    // What this file says about the order as a whole. A payment block speaks
    // for it only when there is no other block it could be leaving out.
    const code = (r: StatusReport) => r.statusCode.toUpperCase();
    const group = batch.filter((r) => r.level === 'group').map(code).at(-1);
    const blocks = batch.filter((r) => r.level === 'block').map(code);
    const whole = group ?? (blocks.length >= order.blocks && new Set(blocks).size === 1 ? blocks[0] : undefined);
    if (whole === 'PART' || (whole !== 'RJCT' && blocks.includes('RJCT')) || (group === undefined && blocks.includes('PART'))) partly = true;

    for (const report of batch) {
      if (report.level !== 'tx') continue;
      const status = code(report) === 'RJCT' ? 'rejected' : code(report) === 'ACSC' ? 'settled' : null;
      if (status === null) continue;
      if (report.endToEndId === null) {
        if (status === 'rejected') unnamedRejections += 1;
        continue;
      }
      const before = transfers.get(report.endToEndId)?.status ?? (others === 'settled' ? 'settled' : status);
      transfers.set(report.endToEndId, {
        end_to_end_id: report.endToEndId,
        status: before === status ? status : 'contested',
        reason_code: report.reasonCode,
        reason: report.reason,
      });
    }

    if (whole === 'RJCT') wholeRejected = true;
    if (whole === 'ACSC') others = 'settled';
    const codes = batch.map(code);
    if (codes.some((c) => ['ACCP', 'ACTC', 'ACSP', 'ACWC'].includes(c))) progress = 'accepted';
    else if (codes.includes('PDNG') && progress === 'unknown') progress = 'pending';
  }

  const listed = [...transfers.values()];
  const count = (status: TransferOutcome['status']) => listed.filter((t) => t.status === status).length;
  const rejected = count('rejected') + unnamedRejections;

  let verdict: ReportVerdict = progress;
  if (wholeRejected) {
    verdict = others === 'settled' || count('settled') + count('contested') > 0 ? 'contested' : 'rejected';
  } else if (rejected > 0 && rejected === order.txCount) {
    verdict = 'rejected';
  } else if (partly || rejected + count('contested') > 0) {
    verdict = 'partial';
  } else if (others === 'settled' || (listed.length > 0 && count('settled') === order.txCount)) {
    verdict = 'settled';
  }
  return { verdict, transfers: listed, others };
}

function nullIfEmpty(value: string): string | null {
  return value === '' ? null : value;
}
