import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

/**
 * Outbound target policy — the guard on server-side request forgery.
 *
 * This service sits INSIDE the customer's stack and makes HTTP calls to URLs
 * an operator configured. That is exactly the position an attacker wants: a
 * webhook pointed at `http://ps01:4001/api/...` or at a cloud metadata
 * endpoint turns "can configure a URL" into "can reach the private network".
 *
 * So a target that resolves into a private, loopback, link-local or otherwise
 * internal range is refused. Legitimate in-stack callbacks — a workflow ringing
 * back into a module of the same deployment — stay possible through
 * `EGRESS_ALLOW_HOSTS`, which the generated stack fills in with its own
 * hostnames.
 *
 * The check runs twice: once before a call, for a refusal that can name its
 * reason, and again inside the connect (`egressFetch`), on the very addresses
 * the socket is about to use. The second one is what stops DNS rebinding — a
 * name that answers public for the check and private a moment later for the
 * connect — which the built-in `fetch`, resolving on its own, let through.
 *
 * One deliberate limit, stated rather than hidden: a name that does not
 * resolve is allowed through the pre-flight check. There is nothing to reach,
 * and the connect fails on its own a moment later; refusing there would turn
 * every DNS hiccup into a policy error.
 */

export type EgressMode = 'block' | 'observe' | 'off';

export interface EgressPolicy {
  /**
   * `block` refuses an internal target, `observe` only reports it, `off`
   * skips the check entirely (the default for library callers and tests).
   */
  mode: EgressMode;
  /** Hostnames — or `host:port` — that bypass the check entirely. */
  allowHosts: ReadonlySet<string>;
}

export function egressPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): EgressPolicy {
  return {
    mode: env.EGRESS_MODE === 'observe' ? 'observe' : env.EGRESS_MODE === 'off' ? 'off' : 'block',
    allowHosts: new Set(
      (env.EGRESS_ALLOW_HOSTS ?? '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}

/** The unchecked policy used where nothing is configured (tests, libraries). */
export const OPEN_EGRESS: EgressPolicy = { mode: 'off', allowHosts: new Set() };

export interface EgressVerdict {
  allowed: boolean;
  /** Why it was refused — safe to put in a delivery's `last_error`. */
  reason?: string;
}

/** Resolve a hostname to its addresses. Injectable so tests stay offline. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

const defaultResolve: ResolveHost = async (hostname) => {
  const addresses = await lookup(hostname, { all: true });
  return addresses.map((a) => a.address);
};

function ipv4IsInternal(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking, routed internally in some clouds
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast and reserved
  return false;
}

/**
 * An IPv6 literal as its eight 16-bit groups, or null when it is not one.
 *
 * Text matching is not enough here: `new URL()` rewrites `[::ffff:127.0.0.1]`
 * to `[::ffff:7f00:1]`, so a pattern looking for a dotted quad never sees the
 * loopback it carries. Judging the numbers closes every spelling at once.
 */
function ipv6Groups(address: string): number[] | null {
  let value = address;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((p) => p > 255)) return null;
    value = `${value.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => (part === '' ? [] : part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...head, ...new Array<number>(fill).fill(0), ...tail];
  return groups.some((g) => Number.isNaN(g)) ? null : groups;
}

/** The IPv4 address held in two 16-bit groups, as a dotted quad. */
function ipv4From(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

function ipv6IsInternal(address: string): boolean {
  const groups = ipv6Groups(address.toLowerCase().split('%')[0]!); // drop any zone index
  if (groups === null) return true; // nothing we can read is nothing we vouch for
  const [g0, g1, g2, , , g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const zero = (from: number, to: number): boolean => groups.slice(from, to).every((g) => g === 0);
  // Forms that carry an IPv4 address are judged by that address: each one is
  // a way to spell 127.0.0.1 or 169.254.169.254 that a v6-only rule misses.
  if (zero(0, 5) && g5 === 0xffff) return ipv4IsInternal(ipv4From(g6, g7)); // IPv4-mapped ::ffff:0:0/96
  // IPv4-compatible ::/96 — `::` and `::1` land in 0.0.0.0/8 and are refused with it.
  if (zero(0, 6)) return ipv4IsInternal(ipv4From(g6, g7));
  if (g0 === 0x64 && g1 === 0xff9b && zero(2, 6)) return ipv4IsInternal(ipv4From(g6, g7)); // NAT64 64:ff9b::/96
  if (g0 === 0x2002) return ipv4IsInternal(ipv4From(g1, g2)); // 6to4 2002::/16
  // Teredo 2001::/32 is refused whole rather than judged by what it embeds: it
  // carries TWO IPv4 addresses (the relay server, and the client XOR-obscured
  // in the last 32 bits), a tunnel endpoint is never an API, and a relay on
  // the path can deliver to whichever address it decodes.
  if (g0 === 0x2001 && g1 === 0) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local (fc00::/7)
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfec0) return true; // site-local (fec0::/10), deprecated but still routed by some stacks
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function addressIsInternal(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return ipv4IsInternal(address);
  if (kind === 6) return ipv6IsInternal(address);
  return true; // not an address at all — nothing we are willing to vouch for
}

/**
 * Judge one outbound URL. Never throws: a caller gets a verdict, and decides
 * whether to refuse (block mode) or merely record it (observe mode).
 */
export async function checkEgressTarget(
  rawUrl: string,
  policy: EgressPolicy,
  resolve: ResolveHost = defaultResolve,
): Promise<EgressVerdict> {
  if (policy.mode === 'off') return { allowed: true };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: `not a valid URL: ${rawUrl}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { allowed: false, reason: `protocol ${url.protocol} is not allowed` };
  }

  const { allowed, reason } = await checkEgressHost(url.hostname, url.port, policy, resolve);
  return allowed ? { allowed } : { allowed, reason };
}

/**
 * Judge one host and port — the part of the check that is not about HTTP, so
 * a mailbox (IMAP) connection goes through the same gate. Returns the address
 * the check approved: a caller that opens its own socket connects to exactly
 * that address, which closes the rebinding gap `fetch` leaves open.
 */
export async function checkEgressHost(
  rawHost: string,
  port: string | number,
  policy: EgressPolicy,
  resolve: ResolveHost = defaultResolve,
): Promise<EgressVerdict & { address?: string }> {
  const hostname = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (policy.mode === 'off' || policy.allowHosts.has(hostname) || policy.allowHosts.has(`${hostname}:${port}`)) {
    return { allowed: true, address: hostname };
  }

  // A literal address needs no lookup — and must not get one, or a resolver
  // could be talked into answering for it.
  if (isIP(hostname) !== 0) {
    return addressIsInternal(hostname)
      ? { allowed: false, reason: `${hostname} is an internal address` }
      : { allowed: true, address: hostname };
  }

  let addresses: string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    return { allowed: true, address: hostname }; // unresolvable: nothing to reach, let the connect fail
  }
  const internal = addresses.find((address) => addressIsInternal(address));
  return internal === undefined
    ? { allowed: true, address: addresses[0] ?? hostname }
    : { allowed: false, reason: `${hostname} resolves to the internal address ${internal}` };
}

/**
 * Apply a verdict: in `block` mode an internal target is refused, in `observe`
 * mode it is only logged. Returns whether the caller may proceed.
 */
export function enforceEgress(verdict: EgressVerdict, policy: EgressPolicy, service: string, url: string): boolean {
  if (verdict.allowed) return true;
  if (policy.mode === 'observe') {
    console.warn(`[${service}] egress would be blocked (observe mode): ${url} — ${verdict.reason}`);
    return true;
  }
  return false;
}

/**
 * What `egressFetch` answers: the status and the whole body. Redirects come
 * back as a 3xx like any other answer — `node:http` never follows one, which
 * is the rule every caller here wants (the check vetted this URL, not wherever
 * a 302 points).
 */
export interface EgressResponse {
  ok: boolean;
  status: number;
  body: Buffer;
  text: () => Promise<string>;
  /** Response headers by lower-case name: an MCP server's session id and its sign-in hint live there. */
  headers: { get(name: string): string | null };
}

export interface EgressRequest {
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  /** Aborts the request — connect, send and the whole response. */
  signal?: AbortSignal;
  /**
   * Refuse a response body larger than this: a web page an agent asked for
   * must not stream gigabytes into this process before anyone can cut it.
   */
  maxBytes?: number;
}

/**
 * The connect-time half of the check: a `lookup` for the socket that resolves
 * the name itself and refuses when any answer is internal. The socket then
 * connects to an address this function vetted, not to whatever a second
 * resolution says — a DNS answer that flips from public to private between
 * the pre-flight check and the connect (rebinding) is caught here.
 */
function pinnedLookup(policy: EgressPolicy, bypass: boolean, resolve: ResolveHost): LookupFunction {
  return (hostname, options, callback) => {
    const done = callback as (err: Error | null, address: string | LookupAddress[], family?: number) => void;
    resolve(hostname).then(
      (addresses) => {
        const internal = addresses.find((address) => addressIsInternal(address));
        if (internal !== undefined && !bypass && policy.mode !== 'off') {
          const reason = `${hostname} resolves to the internal address ${internal}`;
          if (policy.mode === 'block') {
            done(Object.assign(new Error(`refused by egress policy: ${reason}`), { code: 'EEGRESS' }), '');
            return;
          }
          console.warn(`[egress] connect would be blocked (observe mode): ${reason}`);
        }
        const entries = addresses
          .map((address) => ({ address, family: isIP(address) }))
          .filter((entry) => entry.family !== 0 && (!options.family || entry.family === options.family));
        if (entries.length === 0) {
          done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }), '');
          return;
        }
        if (options.all) done(null, entries);
        else done(null, entries[0]!.address, entries[0]!.family);
      },
      (err: unknown) => done(err instanceof Error ? err : new Error(String(err)), ''),
    );
  };
}

/**
 * One outbound HTTP(S) request with the connection pinned to an address the
 * egress policy approved. The built-in `fetch` resolves the name a second time
 * and offers no hook into that, so every outbound call of this service goes
 * through here instead. A literal address gets no lookup at all, so it is
 * judged here directly.
 */
export function egressFetch(
  policy: EgressPolicy,
  resolve: ResolveHost = defaultResolve,
): (url: string, init: EgressRequest) => Promise<EgressResponse> {
  return (rawUrl, init) =>
    new Promise<EgressResponse>((settle, reject) => {
      const url = new URL(rawUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        reject(new Error(`refused by egress policy: protocol ${url.protocol} is not allowed`));
        return;
      }
      const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      const bypass = policy.allowHosts.has(hostname) || policy.allowHosts.has(`${hostname}:${url.port}`);
      if (policy.mode === 'block' && !bypass && isIP(hostname) !== 0 && addressIsInternal(hostname)) {
        reject(new Error(`refused by egress policy: ${hostname} is an internal address`));
        return;
      }
      const headers: Record<string, string> = { ...init.headers };
      const body = init.body === undefined ? undefined : typeof init.body === 'string' ? Buffer.from(init.body) : init.body;
      // A length rather than chunked encoding: some receivers (banks among
      // them) refuse a chunked POST, and `fetch` sent a length too.
      if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-length')) {
        headers['content-length'] = String(body.byteLength);
      }
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(
        {
          protocol: url.protocol,
          hostname,
          port,
          path: `${url.pathname}${url.search}`,
          method: init.method,
          headers,
          signal: init.signal,
          lookup: pinnedLookup(policy, bypass, resolve),
          // A fresh socket every time. The global agent keeps sockets alive
          // and hands one back by host and port alone, with no lookup — a
          // connection opened under another verdict would skip this one.
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          res.on('data', (chunk: Buffer) => {
            received += chunk.byteLength;
            if (init.maxBytes !== undefined && received > init.maxBytes) {
              req.destroy();
              reject(new Error(`the response is larger than ${init.maxBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('aborted', () => reject(new Error('the response was cut off')));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const all = Buffer.concat(chunks);
            const raw = res.headers;
            const headers = {
              get: (name: string): string | null => {
                const value = raw[name.toLowerCase()];
                return value === undefined ? null : Array.isArray(value) ? value.join(', ') : String(value);
              },
            };
            settle({ ok: status >= 200 && status < 300, status, body: all, text: async () => all.toString('utf8'), headers });
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
}
