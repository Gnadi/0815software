import { randomBytes } from 'node:crypto';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { OutboundMessage, Provider, SendOutcome } from './index.js';
import { senderOf } from './sender.js';

/**
 * Mail through the company's own server (Exchange, Postfix, the relay of a
 * hosting provider) — what a stack in the company network has where it has no
 * Resend account (docs/NETWORK.md). SMTP over node:net and node:tls: the
 * dialogue is small enough that a library would add more surface than it
 * saves (CLAUDE.md, rule 6).
 */

/**
 * How the connection is protected. `starttls` (587): plain, then upgraded
 * before anything is said that matters — and refused when the server does not
 * offer the upgrade, rather than carrying on in the clear. `tls` (465):
 * encrypted from the first byte. `none`: an internal relay that accepts mail
 * from this host by address, only with SMTP_ALLOW_PLAINTEXT=true.
 */
export type SmtpSecurity = 'starttls' | 'tls' | 'none';

export interface SmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurity;
  /** Unset: the relay knows this host by its address and asks for no sign-in. */
  user: string | null;
  password: string | null;
  /** The sender when the channel names none. */
  from: string;
  /** PEM of the company's root, for a server whose certificate it signed. */
  ca: string | null;
  /** The name this host gives in EHLO. */
  clientName: string;
  timeoutMs: number;
}

/** A failure the server will give again: retrying it only fills the queue. */
class SmtpError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

const ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+\.[^\s<>@,;:"()[\]\\]+$/;
/** A header value that could start a header of its own is how mail gets forged. */
const hasLineBreak = (s: string) => /[\r\n]/.test(s);

/** RFC 2047: a subject with umlauts, as every mail client reads it. */
export function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  // Encoded words stay short (RFC 2047 § 2: at most 75 characters each), split
  // on whole characters so no UTF-8 sequence is cut in half.
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

/**
 * `Müller GmbH <rechnung@firma.de>` with the name as RFC 2047 words: raw
 * 8-bit characters are not allowed in a header, and mail servers answer them
 * with a mangled sender, a spam score or a refusal. The address stays as is.
 */
export function encodeSender(from: string): string {
  const named = /^(.*?)\s*(<[^<>]+>)\s*$/.exec(from);
  if (!named || /^[\x20-\x7e]*$/.test(named[1]!)) return from;
  // The quotes belong to the header syntax, not to the name.
  return `${encodeHeader(named[1]!.replace(/^"(.*)"$/, '$1'))} ${named[2]}`;
}

/**
 * The message as it goes after DATA. The body is base64: no line is longer
 * than 76 characters and none starts with a dot, so neither the 998-character
 * limit nor dot-stuffing can bend an invoice mail; the stuffing below still
 * guards every other line.
 */
export function renderMessage(m: { from: string; to: string; subject: string; body: string; plain?: boolean; date: Date; messageId: string }): string {
  const body = Buffer.from(m.body, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  const lines = [
    `From: ${encodeSender(m.from)}`,
    `To: ${m.to}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${m.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${m.messageId}`,
    'MIME-Version: 1.0',
    `Content-Type: text/${m.plain ? 'plain' : 'html'}; charset=utf-8`,
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ];
  return lines.join('\r\n').replace(/^\./gm, '..');
}

/** One reply of the server: its code and its text, multi-line replies joined. */
interface Reply {
  code: number;
  text: string;
}

/**
 * The conversation over one socket: write a line, read the whole reply. A
 * reply may span lines ("250-…" until "250 …") and may arrive in pieces or
 * several in one packet, so the reader buffers.
 */
class Dialogue {
  private buffer = '';
  private waiting: ((r: Reply | Error) => void) | null = null;
  private lines: string[] = [];
  private failure: Error | null = null;

  constructor(private socket: Socket | TLSSocket) {
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.take(chunk));
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('the server closed the connection')));
  }

  /** Continue on an upgraded socket (STARTTLS): the old one carries nothing further. */
  swap(socket: TLSSocket) {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('close');
    this.socket.removeAllListeners('error');
    this.socket = socket;
    this.buffer = '';
    this.attach(socket);
  }

  private take(chunk: string) {
    this.buffer += chunk;
    let at: number;
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: this.lines.map((l) => l.slice(4)).join('\n') };
        this.lines = [];
        const w = this.waiting;
        this.waiting = null;
        w?.(reply);
      }
    }
  }

  private fail(err: Error) {
    this.failure ??= err;
    const w = this.waiting;
    this.waiting = null;
    w?.(err);
  }

  read(): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting = (r) => (r instanceof Error ? reject(r) : resolve(r));
    });
  }

  async say(line: string, expect: number[], what = line.split(' ')[0]): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.expect(expect, what);
  }

  async expect(codes: number[], what: string): Promise<Reply> {
    const reply = await this.read();
    if (!codes.includes(reply.code)) {
      // 4xx: try again later (greylisting, a full mailbox, a busy server);
      // 5xx: the same answer will come every time.
      throw new SmtpError(`SMTP ${what}: ${reply.code} ${reply.text.split('\n')[0]}`, reply.code >= 500);
    }
    return reply;
  }

  get raw(): Socket | TLSSocket {
    return this.socket;
  }
}

/** SNI carries names only (RFC 6066 § 3); the certificate is still checked against an address. */
const sni = (host: string) => (isIP(host) ? {} : { servername: host });

/**
 * One delivery's lifeline. A server that accepts the connection and then says
 * nothing — in the TLS handshake, in the middle of an upgrade — raises no
 * error of its own, and every later mail waits behind this one (queue.ts). So
 * the silence limit is on each socket from the moment it exists, and a limit
 * on the whole delivery stops a server that answers one byte at a time.
 */
class Lifeline {
  private socket: Socket | TLSSocket | null = null;
  private readonly timer: NodeJS.Timeout;
  private giveUp!: (err: Error) => void;
  /** Rejects when the delivery is given up; never resolves. */
  readonly cut: Promise<never>;

  constructor(private readonly cfg: SmtpConfig) {
    this.cut = new Promise<never>((_, reject) => {
      this.giveUp = (err) => {
        reject(err);
        this.socket?.destroy();
      };
    });
    this.cut.catch(() => undefined);
    const whole = cfg.timeoutMs * DELIVERY_TIMEOUTS;
    this.timer = setTimeout(() => this.giveUp(new Error(`SMTP: ${cfg.host} did not take the mail within ${whole} ms`)), whole);
  }

  hold<S extends Socket>(socket: S): S {
    this.socket = socket;
    const { host, timeoutMs } = this.cfg;
    socket.setTimeout(timeoutMs, () => this.giveUp(new Error(`SMTP: no answer from ${host} within ${timeoutMs} ms`)));
    // Whoever listens decides what an error means; nobody listening must not
    // take the process down.
    socket.on('error', () => undefined);
    return socket;
  }

  end() {
    clearTimeout(this.timer);
    this.socket?.destroy();
  }
}

/** How many silence limits a whole delivery may take. */
const DELIVERY_TIMEOUTS = 4;

function open(cfg: SmtpConfig, line: Lifeline): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = line.hold(
      cfg.security === 'tls'
        ? tlsConnect({ host: cfg.host, port: cfg.port, ...sni(cfg.host), ...(cfg.ca ? { ca: cfg.ca } : {}) }, () => resolve(socket))
        : netConnect({ host: cfg.host, port: cfg.port }, () => resolve(socket)),
    );
    socket.once('error', reject);
  });
}

function upgrade(socket: Socket, cfg: SmtpConfig, line: Lifeline): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = line.hold(tlsConnect({ socket, host: cfg.host, ...sni(cfg.host), ...(cfg.ca ? { ca: cfg.ca } : {}) }, () => resolve(secure)));
    secure.once('error', reject);
  });
}

const extensions = (ehlo: Reply) => ehlo.text.split('\n').map((l) => l.trim().toUpperCase());

async function deliver(cfg: SmtpConfig, from: string, to: string, data: string): Promise<string> {
  const line = new Lifeline(cfg);
  try {
    return await Promise.race([line.cut, converse(cfg, from, to, data, line)]);
  } finally {
    line.end();
  }
}

async function converse(cfg: SmtpConfig, from: string, to: string, data: string, line: Lifeline): Promise<string> {
  const socket = await open(cfg, line);
  const d = new Dialogue(socket);
  try {
    await d.expect([220], 'greeting');
    let ehlo = await d.say(`EHLO ${cfg.clientName}`, [250]);
    let encrypted = cfg.security === 'tls';
    if (cfg.security === 'starttls') {
      if (!extensions(ehlo).includes('STARTTLS')) {
        throw new SmtpError(`SMTP: ${cfg.host} does not offer STARTTLS — refusing to send in the clear (SMTP_SECURE=starttls)`, true);
      }
      await d.say('STARTTLS', [220]);
      const secure = await upgrade(socket as Socket, cfg, line);
      d.swap(secure);
      encrypted = true;
      ehlo = await d.say(`EHLO ${cfg.clientName}`, [250]);
    }
    if (cfg.user !== null) {
      // The password never crosses an unencrypted line, whatever is configured.
      if (!encrypted) throw new SmtpError('SMTP: refusing to send the password over an unencrypted connection', true);
      const auth = extensions(ehlo).find((l) => l.startsWith('AUTH'))?.split(/[\s=]+/).slice(1) ?? [];
      if (auth.includes('PLAIN')) {
        await d.say(`AUTH PLAIN ${Buffer.from(`\0${cfg.user}\0${cfg.password ?? ''}`).toString('base64')}`, [235], 'AUTH');
      } else if (auth.includes('LOGIN')) {
        await d.say('AUTH LOGIN', [334], 'AUTH');
        await d.say(Buffer.from(cfg.user).toString('base64'), [334], 'AUTH');
        await d.say(Buffer.from(cfg.password ?? '').toString('base64'), [235], 'AUTH');
      } else {
        throw new SmtpError(`SMTP: ${cfg.host} offers no sign-in this client speaks (PLAIN, LOGIN)`, true);
      }
    }
    await d.say(`MAIL FROM:<${from}>`, [250], 'MAIL FROM');
    await d.say(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO');
    await d.say('DATA', [354]);
    d.raw.write(`${data}\r\n.\r\n`);
    const accepted = await d.expect([250], 'DATA');
    await d.say('QUIT', [221]).catch(() => undefined);
    return accepted.text.split('\n')[0];
  } finally {
    d.raw.destroy();
  }
}

/** The address inside a From value: `Firma <rechnung@firma.de>` → rechnung@firma.de. */
const bare = (from: string) => /<([^>]+)>\s*$/.exec(from)?.[1] ?? from.trim();


export function smtpProvider(cfg: SmtpConfig, deps: { now?: () => Date } = {}): Provider {
  return {
    name: 'smtp-email',
    async send(msg: OutboundMessage): Promise<SendOutcome> {
      const from = senderOf(msg.config, cfg.from);
      const subject = msg.subject ?? '';
      // Refused before connecting: a recipient or subject with a line break
      // would write headers of its own, and the server would answer the same
      // way to every retry.
      if (!ADDRESS.test(msg.to)) return { ok: false, permanent: true, error: `SMTP: "${msg.to}" is not one email address` };
      if (!ADDRESS.test(bare(from)) || hasLineBreak(from)) return { ok: false, permanent: true, error: `SMTP: the sender "${from}" is not an email address` };
      if (hasLineBreak(subject)) return { ok: false, permanent: true, error: 'SMTP: the subject contains a line break' };
      const domain = bare(from).split('@')[1];
      const messageId = `<${randomBytes(12).toString('hex')}@${domain}>`;
      const data = renderMessage({ from, to: msg.to, subject, body: msg.body, plain: msg.plain, date: (deps.now ?? (() => new Date()))(), messageId });
      try {
        const accepted = await deliver(cfg, bare(from), msg.to, data);
        return { ok: true, providerMessageId: `${messageId} ${accepted}`.slice(0, 200) };
      } catch (e) {
        if (e instanceof SmtpError) return { ok: false, permanent: e.permanent, error: e.message };
        // Connection refused, a timeout, a certificate the server presents
        // that does not verify: possibly passing, so the queue tries again.
        return { ok: false, error: `SMTP ${cfg.host}:${cfg.port}: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };
}
