import { attrOf, canonicalize, childrenOf, el, findAll, render, textOf, type NsMap, type XmlElement } from './xml.js';
import { sha256, signAuth, verifyAuth } from './crypto.js';

/**
 * The `AuthSignature` — XML Digital Signature as EBICS narrows it.
 *
 * A general XML-DSig implementation is a large and dangerous thing: arbitrary
 * transforms, arbitrary reference URIs, arbitrary algorithms, and a long
 * history of signature-wrapping attacks that come from being flexible about
 * *what* was signed. EBICS uses exactly one shape, so this file implements only
 * that shape and refuses everything else:
 *
 * - **One reference**, whose URI is literally `#xpointer(//*[@authenticate='true'])`.
 * - **One transform**: exclusive canonicalisation.
 * - **SHA-256** digest, signed with **RSASSA-PKCS1-v1_5 over SHA-256** using the
 *   X002 key.
 *
 * Because the reference selects nodes by an attribute rather than by id, the
 * signed content is "every element marked `authenticate='true'`, in document
 * order, each canonicalised and concatenated". That selection is the security
 * boundary: `verify` recomputes it from the received document rather than
 * trusting anything the sender said about it. An attribute, though, says
 * nothing about WHERE an element stands: the signed header can be moved into a
 * child nobody reads and an unsigned one put in its place, and the digest still
 * matches. `parse.ts` therefore also holds the signed set of a response to the
 * places the schema gives it, which are the ones it reads (`misplacedIn`).
 */

export const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';

/**
 * The EBICS namespace, declared here rather than in `envelopes.ts` because
 * that module imports this one — and `AuthSignature` is an EBICS element, so
 * this file needs it. `envelopes.ts` re-exports it, keeping one source.
 */
export const EBICS_NS = 'urn:org:ebics:H005';
export const C14N_ALGORITHM = 'http://www.w3.org/2001/10/xml-exc-c14n#';
export const DIGEST_ALGORITHM = 'http://www.w3.org/2001/04/xmlenc#sha256';
export const SIGNATURE_ALGORITHM = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';

/** The only reference URI EBICS uses — and the only one this file accepts. */
export const AUTHENTICATE_URI = "#xpointer(//*[@authenticate='true'])";

export class SignatureError extends Error {}

/**
 * The bytes the signature covers: every element carrying `authenticate="true"`,
 * in document order, canonicalised and concatenated.
 *
 * Concatenation without a separator is what the xpointer reference means, and
 * it is why the ORDER of the nodes matters as much as their content.
 */
export function authenticatedBytes(root: XmlElement): string {
  const nodes = findAll(root, (node) => attrOf(node, 'authenticate') === 'true');
  if (nodes.length === 0) {
    throw new SignatureError('nothing in this document is marked authenticate="true"');
  }
  return nodes.map((node) => canonicalize(node)).join('');
}

/** The same selection over a document we are BUILDING, before it is parsed. */
export function authenticatedBytesOfBuilt(root: XmlElement, ns: NsMap): string {
  // Rendering the whole document first, then re-reading it, would work — but it
  // would also mean the digest depended on the parser. Rendering each selected
  // node directly keeps the outbound path free of the parser entirely.
  const nodes = findAll(root, (node) => attrOf(node, 'authenticate') === 'true');
  if (nodes.length === 0) {
    throw new SignatureError('nothing in this document is marked authenticate="true"');
  }
  return nodes.map((node) => render(node, ns)).join('');
}

/**
 * Build the `AuthSignature` element for a request under construction.
 *
 * The signature is over the DIGEST of the authenticated bytes — SignedInfo
 * carries that digest, and the RSA signature is over SignedInfo's own canonical
 * form. Two levels, and getting them the wrong way round produces a signature
 * the bank rejects with a message about the reference rather than about the key.
 *
 * ## The wrapper is an EBICS element, not a dsig one
 *
 * `ebics_types_H005.xsd` declares `<element name="AuthSignature"
 * type="ds:SignatureType">` in `urn:org:ebics:H005`. Only the TYPE comes from
 * XML Signature, so the wrapper is `ebics:AuthSignature` while its children —
 * `SignedInfo`, `SignatureValue` — stay in the dsig namespace.
 *
 * This was written as `ds:AuthSignature` for a long time, and every test
 * passed: the mock bank looked for it in the same wrong place. A real bank
 * rejects the message outright, and `verifyAuthSignature` could not have found
 * a real bank's signature either. Neither direction worked.
 *
 * Moving it does not disturb the digest: the authenticated node set is
 * `//*[@authenticate='true']`, and this element carries no such attribute.
 */
export function buildAuthSignature(params: {
  root: XmlElement;
  ns: NsMap;
  /** The X002 private key, in PEM. */
  authPrivatePem: string;
}): XmlElement {
  const digest = sha256(authenticatedBytesOfBuilt(params.root, params.ns));

  const signedInfo = el('ds:SignedInfo', {}, [
    el('ds:CanonicalizationMethod', { Algorithm: C14N_ALGORITHM }),
    el('ds:SignatureMethod', { Algorithm: SIGNATURE_ALGORITHM }),
    el('ds:Reference', { URI: AUTHENTICATE_URI }, [
      el('ds:Transforms', {}, [el('ds:Transform', { Algorithm: C14N_ALGORITHM })]),
      el('ds:DigestMethod', { Algorithm: DIGEST_ALGORITHM }),
      el('ds:DigestValue', {}, [digest.toString('base64')]),
    ]),
  ]);

  const signature = signAuth(params.authPrivatePem, render(signedInfo, params.ns));

  return el('e:AuthSignature', {}, [
    signedInfo,
    el('ds:SignatureValue', {}, [signature.toString('base64')]),
  ]);
}

/**
 * What `ebics_response_H005.xsd` marks `authenticate="true"`, by path. An
 * element found at one of these MUST be signed; one signed anywhere else is
 * not this protocol's.
 */
const SIGNED_PATHS = ['header', 'body/ReturnCode', 'body/TimestampBankParameter', 'body/DataTransfer/DataEncryptionInfo'];
/** Elements on the way to them. Two of one, and "which did we read?" has two answers. */
const SINGLE_PATHS = ['body', 'body/DataTransfer', 'AuthSignature'];

/** Why the signed elements of a response are not exactly the ones we read, or null when they are. */
export function misplacedIn(root: XmlElement): string | null {
  const atPath = (path: string): XmlElement[] =>
    path.split('/').reduce<XmlElement[]>((nodes, local) => nodes.flatMap((n) => childrenOf(n, EBICS_NS, local)), [root]);
  const expected = new Set<XmlElement>();
  for (const path of [...SIGNED_PATHS, ...SINGLE_PATHS]) {
    const found = atPath(path);
    if (found.length > 1) return `the response holds ${path} more than once`;
    if (found.length === 0 && path === 'header') return 'the response has no header';
    if (!SIGNED_PATHS.includes(path) || found[0] === undefined) continue;
    if (attrOf(found[0], 'authenticate') !== 'true') return `${path} is not covered by the signature`;
    expected.add(found[0]);
  }
  const stray = findAll(root, (n) => attrOf(n, 'authenticate') === 'true').find((n) => !expected.has(n));
  return stray === undefined ? null : `a signed <${stray.local}> stands where the protocol has none`;
}

export interface VerifyResult {
  ok: boolean;
  /** Why it failed, when it did — for the log, never for the caller to parse. */
  reason?: string;
}

/**
 * Verify the `AuthSignature` on a response the bank sent.
 *
 * Everything here is recomputed from the received document. The signature says
 * what the bank *claims* it signed; the only safe question is whether that
 * matches what the document *actually contains*, so:
 *
 * 1. the algorithms are checked against the ones EBICS allows — an attacker who
 *    can choose the algorithm can choose a weak one;
 * 2. the reference URI must be the EBICS one, so the signature cannot be made
 *    to cover some other, harmless fragment;
 * 3. the digest is recomputed over the nodes actually marked `authenticate`;
 * 4. only then is the RSA signature checked over SignedInfo.
 *
 * That these nodes are the ones a reader goes on to read is `misplacedIn`'s
 * question, asked beside this one. Skipping (2) or (3) — or that — is exactly the signature-wrapping mistake: a valid
 * signature over the wrong bytes.
 */
export function verifyAuthSignature(params: {
  root: XmlElement;
  /** The bank's X002 public key, in PEM. */
  bankAuthPublicPem: string;
}): VerifyResult {
  const { root, bankAuthPublicPem } = params;

  // In the EBICS namespace, not the dsig one — see `buildAuthSignature`.
  const signatureEl = childrenOf(root, EBICS_NS, 'AuthSignature')[0];
  if (signatureEl === undefined) return { ok: false, reason: 'the response carries no AuthSignature' };

  const signedInfo = findAll(signatureEl, (n) => n.uri === DS_NS && n.local === 'SignedInfo')[0];
  if (signedInfo === undefined) return { ok: false, reason: 'the AuthSignature has no SignedInfo' };

  const algorithmOf = (local: string): string | null => {
    const node = findAll(signedInfo, (n) => n.uri === DS_NS && n.local === local)[0];
    return node === undefined ? null : attrOf(node, 'Algorithm');
  };

  if (algorithmOf('CanonicalizationMethod') !== C14N_ALGORITHM) {
    return { ok: false, reason: 'canonicalisation method is not exclusive c14n' };
  }
  if (algorithmOf('SignatureMethod') !== SIGNATURE_ALGORITHM) {
    return { ok: false, reason: 'signature method is not rsa-sha256' };
  }
  if (algorithmOf('DigestMethod') !== DIGEST_ALGORITHM) {
    return { ok: false, reason: 'digest method is not sha256' };
  }

  const references = findAll(signedInfo, (n) => n.uri === DS_NS && n.local === 'Reference');
  if (references.length !== 1) {
    return { ok: false, reason: `expected exactly one Reference, found ${references.length}` };
  }
  if (attrOf(references[0]!, 'URI') !== AUTHENTICATE_URI) {
    // A signature over some other fragment is a valid signature over the wrong
    // thing — the whole point of checking this.
    return { ok: false, reason: 'the Reference does not cover the authenticated nodes' };
  }

  const claimed = textOf(findAll(references[0]!, (n) => n.uri === DS_NS && n.local === 'DigestValue')[0] ?? null).trim();
  let actual: string;
  try {
    actual = sha256(authenticatedBytes(root)).toString('base64');
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'could not select the authenticated nodes' };
  }
  if (claimed !== actual) {
    return { ok: false, reason: 'the digest does not match the authenticated nodes of this document' };
  }

  const signatureValue = textOf(
    findAll(signatureEl, (n) => n.uri === DS_NS && n.local === 'SignatureValue')[0] ?? null,
  ).replace(/\s+/g, '');
  if (signatureValue === '') return { ok: false, reason: 'the AuthSignature has no SignatureValue' };

  const signed = verifyAuth(bankAuthPublicPem, canonicalize(signedInfo), Buffer.from(signatureValue, 'base64'));
  return signed ? { ok: true } : { ok: false, reason: 'the signature does not verify against the bank key' };
}
