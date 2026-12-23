import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import { BlockList, connect, isIP, type LookupFunction, type Socket } from 'node:net';

/**
 * The browser's only way out: a forward proxy of its own on the loopback
 * address, one per session. Chromium is started with it and resolves no name
 * itself, so EVERY connection passes here — a shared or service worker's, a
 * WebSocket's, a beacon's, a redirect's — where the DevTools guard
 * (server/chromium.ts) sees only what a page or frame requests.
 *
 * It decides on the address the socket is about to use, not on the name: a
 * public name that resolves to an address inside the network is refused, and
 * one that changes its answer between check and connect gains nothing, because
 * check and connect are the same lookup.
 */

/** Whether a connection to `host:port`, now resolved to `address`, may be made. */
export type MayConnect = (host: string, port: number, address: string) => boolean;

export interface Outbound {
  port: number;
  close(): void;
}

const inside = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3], // multicast and reserved
] as const)
  inside.addSubnet(net, bits, 'ipv4');

/**
 * Whether an address is anywhere but the public internet. IPv6 is judged the
 * other way round — only global unicast (2000::/3) is public — and what
 * carries an IPv4 address inside (mapped, 6to4, NAT64) never is: the browser
 * has no use for one, and each is a second spelling of an address above.
 */
export function insideAddress(address: string): boolean {
  if (isIP(address) === 4) return inside.check(address, 'ipv4');
  if (isIP(address) !== 6) return true;
  const first = parseInt(address.split(':')[0] || '0', 16);
  return (first & 0xe000) !== 0x2000 || first === 0x2002;
}

const bare = (host: string) => host.replace(/^\[|\]$/g, '').toLowerCase();

/** `host:port` of a CONNECT, or null. */
function authority(raw: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-f:.]+\]|[^:/\s]+):(\d{1,5})$/i.exec(raw);
  return m ? { host: bare(m[1]!), port: Number(m[2]) } : null;
}

export async function startOutbound(may: MayConnect): Promise<Outbound> {
  const refused = (host: string, port: number) => Object.assign(new Error(`${host}:${port} is not reached from here`), { code: 'EREFUSEDBYRULE' });
  /** Resolves and judges in one step; the socket then uses exactly this answer. */
  const lookupFor =
    (port: number): LookupFunction =>
    (host, options, done) => {
      dnsLookup(host, { ...options, all: true }, (err, addresses) => {
        if (err) return done(err, '', 4);
        if (addresses.length === 0 || addresses.some((a) => !may(host, port, a.address))) return done(refused(host, port), '', 4);
        if (options.all) return done(null, addresses as unknown as string);
        done(null, addresses[0]!.address, addresses[0]!.family);
      });
    };
  // A literal address is never looked up, so it is judged here.
  const literalOk = (host: string, port: number) => isIP(host) === 0 || may(host, port, host);

  const sockets = new Set<Socket>();
  const track = (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
    return s;
  };

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = bare(url.hostname);
    const port = Number(url.port || 80);
    if (url.protocol !== 'http:' || !literalOk(host, port)) {
      res.writeHead(403).end();
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const out = http.request({ host, port, method: req.method, path: `${url.pathname}${url.search}`, headers, lookup: lookupFor(port), agent: false }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.rawHeaders);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    out.on('error', (err: NodeJS.ErrnoException) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(err.code === 'EREFUSEDBYRULE' ? 403 : 502).end();
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  // https, wss and ws all arrive as a tunnel.
  server.on('connect', (req, socket: Socket, head) => {
    const to = authority(req.url ?? '');
    if (!to || !literalOk(to.host, to.port)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const out = track(connect({ host: to.host, port: to.port, lookup: lookupFor(to.port) }));
    let open = false;
    out.on('connect', () => {
      open = true;
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on('error', (err: NodeJS.ErrnoException) => {
      if (open) socket.destroy();
      else socket.end(`HTTP/1.1 ${err.code === 'EREFUSEDBYRULE' ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
    });
    out.on('close', () => socket.destroy());
    socket.on('close', () => out.destroy());
  });
  server.on('connection', track);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    close() {
      server.close();
      for (const s of sockets) s.destroy();
    },
  };
}
