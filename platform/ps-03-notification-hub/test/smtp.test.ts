/**
 * Mail through the company's own server (server/providers/smtp-email.ts),
 * against a small SMTP server in this file that speaks the protocol of
 * RFC 5321 (with STARTTLS, RFC 3207, and AUTH, RFC 4954) and records the
 * conversation. fixtures/smtp-test.crt is a self-signed certificate for
 * 127.0.0.1, standing in for the company's own authority.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { configFromEnv } from '../server/config.js';
import { encodeHeader, encodeSender, renderMessage, smtpProvider, type SmtpConfig } from '../server/providers/smtp-email.js';
import { buildResolver } from '../server/providers/registry.js';
import { openDb } from '../server/db.js';
import { enqueue, tick } from '../server/queue.js';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const CERT = fixture('smtp-test.crt');
const KEY = fixture('smtp-test.key');

interface FakeOptions {
  /** Offer STARTTLS in EHLO. */
  starttls?: boolean;
  /** Speak TLS from the first byte (port 465). */
  implicitTls?: boolean;
  /** AUTH mechanisms to offer; empty = none. */
  auth?: string[];
  user?: string;
  password?: string;
  /** Answer RCPT TO with this instead of 250. */
  rcpt?: string;
  /** Answer the end of DATA with this instead of 250. */
  dataReply?: string;
}

interface Fake {
  port: number;
  /** Every command the client sent, in order, TLS or not. */
  commands: string[];
  /** Whether each command came over an encrypted connection. */
  encrypted: boolean[];
  /** The message after DATA, without the final dot. */
  data: string;
  close(): Promise<void>;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

async function fakeSmtp(o: FakeOptions = {}): Promise<Fake> {
  const fake: Fake = { port: 0, commands: [], encrypted: [], data: '', close: async () => undefined };
  const server = createServer((raw) => {
    let socket: Socket | TLSSocket = raw;
    let encrypted = false;
    let inData = false;
    let authStep: 'none' | 'user' | 'pass' = 'none';
    let buffer = '';
    const say = (line: string) => socket.write(`${line}\r\n`);
    const ehlo = () => {
      const caps = ['250-smtp.test greets you'];
      if (o.starttls && !encrypted) caps.push('250-STARTTLS');
      if (o.auth?.length) caps.push(`250-AUTH ${o.auth.join(' ')}`);
      caps.push('250 8BITMIME');
      socket.write(`${caps.join('\r\n')}\r\n`);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let at: number;
      while ((at = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            say(o.dataReply ?? '250 2.0.0 Ok: queued as ABC123');
          } else fake.data += `${line}\r\n`;
          continue;
        }
        fake.commands.push(line);
        fake.encrypted.push(encrypted);
        if (authStep === 'user') {
          authStep = 'pass';
          say('334 UGFzc3dvcmQ6');
          continue;
        }
        if (authStep === 'pass') {
          authStep = 'none';
          say(Buffer.from(line, 'base64').toString() === o.password ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication failed');
          continue;
        }
        const [verb] = line.split(' ');
        switch (verb.toUpperCase()) {
          case 'EHLO':
            ehlo();
            break;
          case 'STARTTLS':
            say('220 2.0.0 Ready to start TLS');
            socket.removeListener('data', onData);
            socket = new TLSSocket(raw, { isServer: true, cert: CERT, key: KEY });
            socket.on('data', onData);
            socket.on('error', () => undefined);
            encrypted = true;
            break;
          case 'AUTH': {
            const [, mech, initial] = line.split(' ');
            if (mech === 'PLAIN') {
              const [, user, pass] = Buffer.from(initial, 'base64').toString().split('\0');
              say(user === o.user && pass === o.password ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication failed');
            } else {
              authStep = 'user';
              say('334 VXNlcm5hbWU6');
            }
            break;
          }
          case 'MAIL':
            say('250 2.1.0 Ok');
            break;
          case 'RCPT':
            say(o.rcpt ?? '250 2.1.5 Ok');
            break;
          case 'DATA':
            inData = true;
            say('354 End data with <CR><LF>.<CR><LF>');
            break;
          case 'QUIT':
            say('221 2.0.0 Bye');
            socket.end();
            break;
          default:
            say('502 5.5.2 Error: command not recognized');
        }
      }
    };
    if (o.implicitTls) {
      socket = new TLSSocket(raw, { isServer: true, cert: CERT, key: KEY });
      encrypted = true;
    }
    socket.on('data', onData);
    socket.on('error', () => undefined);
    say('220 smtp.test ESMTP');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.port = (server.address() as { port: number }).port;
  return fake;
}

const config = (fake: Fake, over: Partial<SmtpConfig> = {}): SmtpConfig => ({
  host: '127.0.0.1',
  port: fake.port,
  security: 'starttls',
  user: 'rechnung@firma.test',
  password: 'geheim',
  from: 'Firma GmbH <rechnung@firma.de>',
  ca: CERT,
  clientName: 'ps03.firma.internal',
  timeoutMs: 5000,
  ...over,
});

const mail = (over: Partial<{ to: string; subject: string; body: string; config: Record<string, unknown> }> = {}) => ({
  channelType: 'email' as const,
  to: 'kunde@beispiel.at',
  subject: 'Ihre Rechnung RE-2026-0042',
  body: '<p>Grüß Gott, anbei Ihre Rechnung.</p>',
  config: {},
  ...over,
});

describe('sending through the company’s mail server', () => {
  it('upgrades to TLS before it signs in, and delivers the mail', async () => {
    const fake = await fakeSmtp({ starttls: true, auth: ['PLAIN', 'LOGIN'], user: 'rechnung@firma.test', password: 'geheim' });
    const outcome = await smtpProvider(config(fake)).send(mail());
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.providerMessageId).toMatch(/Ok: queued as ABC123/);
    const verbs = fake.commands.map((c) => c.split(' ')[0]);
    expect(verbs).toEqual(['EHLO', 'STARTTLS', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    // Everything from the second EHLO on went over TLS; the password never in the clear.
    expect(fake.encrypted.slice(verbs.indexOf('AUTH'))).toEqual([true, true, true, true, true]);
    expect(fake.commands).toContain('MAIL FROM:<rechnung@firma.de>');
    expect(fake.commands).toContain('RCPT TO:<kunde@beispiel.at>');
    expect(fake.data).toContain('From: Firma GmbH <rechnung@firma.de>');
    expect(fake.data).toContain('Content-Type: text/html; charset=utf-8');
    const body = fake.data.split('\r\n\r\n')[1].replace(/\r\n/g, '');
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe('<p>Grüß Gott, anbei Ihre Rechnung.</p>');
  });

  it('signs in with LOGIN where the server offers nothing else', async () => {
    const fake = await fakeSmtp({ starttls: true, auth: ['LOGIN'], user: 'rechnung@firma.test', password: 'geheim' });
    expect(await smtpProvider(config(fake)).send(mail())).toMatchObject({ ok: true });
    expect(fake.commands).toContain('AUTH LOGIN');
  });

  it('speaks TLS from the first byte on port 465', async () => {
    const fake = await fakeSmtp({ implicitTls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim' });
    expect(await smtpProvider(config(fake, { security: 'tls' })).send(mail())).toMatchObject({ ok: true });
    expect(fake.encrypted.every(Boolean)).toBe(true);
  });

  it.each([
    ['says nothing on port 465 — the TLS handshake never comes', 'tls', /no answer/, () => undefined],
    [
      'answers STARTTLS and then says nothing',
      'starttls',
      /no answer/,
      (raw: Socket) => {
        raw.write('220 hi\r\n');
        raw.on('data', (d: Buffer) => {
          if (d.toString().startsWith('EHLO')) raw.write('250-smtp.test\r\n250 STARTTLS\r\n');
          else if (d.toString().startsWith('STARTTLS')) raw.write('220 go\r\n');
        });
      },
    ],
    [
      'answers one byte at a time, for ever',
      'starttls',
      /did not take the mail/,
      (raw: Socket) => {
        const drip = setInterval(() => raw.write('2'), 50);
        raw.on('close', () => clearInterval(drip));
      },
    ],
  ] as [string, 'tls' | 'starttls', RegExp, (raw: Socket) => void][])('gives up on a server that %s', async (_what, security, error, behave) => {
    const server = createServer((raw) => {
      raw.on('error', () => undefined);
      raw.resume(); // reads, so that it notices the client hanging up
      behave(raw);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const fake = { port: (server.address() as { port: number }).port } as Fake;
    const outcome = await smtpProvider(config(fake, { security, timeoutMs: 250 })).send(mail());
    // Not permanent: the queue tries it again later, and the next mail now.
    expect(outcome.ok).toBe(false);
    expect(outcome.permanent).toBeFalsy();
    expect(outcome.error).toMatch(error);
  });

  it('refuses to go on in the clear when the server offers no STARTTLS — and does not retry', async () => {
    const fake = await fakeSmtp({ starttls: false, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim' });
    const outcome = await smtpProvider(config(fake)).send(mail());
    expect(outcome).toMatchObject({ ok: false, permanent: true });
    expect(outcome.error).toMatch(/does not offer STARTTLS/);
    expect(fake.commands.some((c) => c.startsWith('AUTH') || c.startsWith('MAIL'))).toBe(false);
  });

  it('does not trust a server certificate the configured authority did not sign', async () => {
    const fake = await fakeSmtp({ starttls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim' });
    const outcome = await smtpProvider(config(fake, { ca: null })).send(mail());
    expect(outcome.ok).toBe(false);
    expect(fake.commands.some((c) => c.startsWith('AUTH'))).toBe(false);
  });

  it('uses an internal relay without sign-in and without TLS only as configured', async () => {
    const fake = await fakeSmtp({ starttls: false });
    expect(await smtpProvider(config(fake, { security: 'none', user: null, password: null })).send(mail())).toMatchObject({ ok: true });
    expect(fake.commands.map((c) => c.split(' ')[0])).toEqual(['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
  });

  it('never sends a password over a connection that is not encrypted', async () => {
    const fake = await fakeSmtp({ starttls: false, auth: ['PLAIN'] });
    const outcome = await smtpProvider(config(fake, { security: 'none' })).send(mail());
    expect(outcome).toMatchObject({ ok: false, permanent: true });
    expect(fake.commands.some((c) => c.startsWith('AUTH'))).toBe(false);
  });

  it('marks a 5xx as permanent and a 4xx as worth another try', async () => {
    const rejected = await fakeSmtp({ starttls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim', rcpt: '550 5.1.1 User unknown' });
    expect(await smtpProvider(config(rejected)).send(mail())).toMatchObject({ ok: false, permanent: true, error: expect.stringMatching(/RCPT TO: 550/) });
    const greylisted = await fakeSmtp({ starttls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim', rcpt: '451 4.7.1 Greylisted, try again' });
    expect(await smtpProvider(config(greylisted)).send(mail())).toMatchObject({ ok: false, permanent: false });
  });

  it('reports a wrong password as permanent, with the server’s words', async () => {
    const fake = await fakeSmtp({ starttls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'anders' });
    expect(await smtpProvider(config(fake)).send(mail())).toMatchObject({ ok: false, permanent: true, error: expect.stringMatching(/AUTH: 535/) });
  });

  it('refuses a recipient or subject that would write headers of its own, before connecting', async () => {
    const fake = await fakeSmtp({ starttls: true });
    const p = smtpProvider(config(fake));
    expect(await p.send(mail({ to: 'kunde@beispiel.at\r\nBcc: alle@beispiel.at' }))).toMatchObject({ ok: false, permanent: true });
    expect(await p.send(mail({ subject: 'Rechnung\r\nBcc: alle@beispiel.at' }))).toMatchObject({ ok: false, permanent: true });
    expect(fake.commands).toEqual([]);
  });

  it('counts a server that is not there as passing, for the queue to try again', async () => {
    const fake = await fakeSmtp();
    const port = fake.port;
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    const outcome = await smtpProvider(config({ ...fake, port })).send(mail());
    expect(outcome.ok).toBe(false);
    expect(outcome.permanent).toBeUndefined();
  });

  it('sends as MAIL_FROM where the channel still names a reserved example domain', async () => {
    const fake = await fakeSmtp({ starttls: true, auth: ['PLAIN'], user: 'rechnung@firma.test', password: 'geheim' });
    await smtpProvider(config(fake)).send(mail({ config: { from: 'notify@example.com' } }));
    expect(fake.commands).toContain('MAIL FROM:<rechnung@firma.de>');
    await smtpProvider(config(fake)).send(mail({ config: { from: 'Mahnwesen <mahnung@firma.de>' } }));
    expect(fake.commands).toContain('MAIL FROM:<mahnung@firma.de>');
  });
});

describe('the message itself', () => {
  it('encodes a subject with umlauts as RFC 2047 words of at most 75 characters', () => {
    expect(encodeHeader('Invoice 42')).toBe('Invoice 42');
    const encoded = encodeHeader('Zahlungserinnerung für Rechnung RE-2026-0042 — bitte überweisen Sie bis Freitag');
    for (const word of encoded.split('\r\n ')) {
      expect(word.length).toBeLessThanOrEqual(75);
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    }
    const decoded = encoded.split('\r\n ').map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('');
    expect(decoded).toBe('Zahlungserinnerung für Rechnung RE-2026-0042 — bitte überweisen Sie bis Freitag');
  });

  it('encodes a sender name with umlauts, and leaves its address and a plain one alone', () => {
    expect(encodeSender('Firma GmbH <rechnung@firma.de>')).toBe('Firma GmbH <rechnung@firma.de>');
    expect(encodeSender('rechnung@firma.de')).toBe('rechnung@firma.de');
    for (const from of ['Müller GmbH <rechnung@firma.de>', '"Müller GmbH" <rechnung@firma.de>']) {
      const [name, address] = encodeSender(from).split(' ');
      expect(Buffer.from(name!.slice(10, -2), 'base64').toString('utf8')).toBe('Müller GmbH');
      expect(address).toBe('<rechnung@firma.de>');
    }
  });

  it('is plain text when nobody wrote it as HTML, so line breaks and < arrive', () => {
    const text = renderMessage({ from: 'a@firma.de', to: 'b@beispiel.at', subject: 'x', body: 'Preis < 5\n\n<b>Zeile</b>', plain: true, date: new Date(0), messageId: '<1@firma.de>' });
    expect(text).toContain('Content-Type: text/plain; charset=utf-8');
    expect(Buffer.from(text.split('\r\n\r\n')[1]!, 'base64').toString('utf8')).toBe('Preis < 5\n\n<b>Zeile</b>');
  });

  it('keeps every line within the limit of RFC 5322, however long the body', () => {
    const text = renderMessage({ from: 'a@firma.de', to: 'b@beispiel.at', subject: 'x', body: `<p>${'Rechnung '.repeat(2000)}</p>`, date: new Date(0), messageId: '<1@firma.de>' });
    for (const line of text.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    expect(text).toContain('Date: Thu, 01 Jan 1970 00:00:00 +0000');
  });
});

describe('configuration', () => {
  const base = { SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'rechnung@firma.de' };

  it('is off without SMTP_HOST, and defaults to STARTTLS on 587', () => {
    expect(configFromEnv({}).smtp).toBeNull();
    expect(configFromEnv(base).smtp).toMatchObject({ host: 'mail.firma.internal', port: 587, security: 'starttls', user: null, from: 'rechnung@firma.de' });
    expect(configFromEnv({ ...base, SMTP_SECURE: 'tls' }).smtp!.port).toBe(465);
  });

  it('refuses every half-configuration at start', () => {
    expect(() => configFromEnv({ SMTP_HOST: 'mail.firma.internal' })).toThrow(/MAIL_FROM/);
    expect(() => configFromEnv({ ...base, SMTP_SECURE: 'ssl' })).toThrow(/starttls, tls or none/);
    expect(() => configFromEnv({ ...base, SMTP_SECURE: 'none' })).toThrow(/SMTP_ALLOW_PLAINTEXT=true/);
    expect(() => configFromEnv({ ...base, SMTP_PASSWORD: 'x' })).toThrow(/SMTP_USER is not/);
    expect(() => configFromEnv({ ...base, SMTP_USER: 'x' })).toThrow(/SMTP_PASSWORD is not/);
    expect(() => configFromEnv({ ...base, SMTP_SECURE: 'none', SMTP_ALLOW_PLAINTEXT: 'true', SMTP_USER: 'x', SMTP_PASSWORD: 'y' })).toThrow(/in the clear/);
    expect(() => configFromEnv({ ...base, SMTP_CA_FILE: '/nowhere/ca.crt' })).toThrow(/cannot be read/);
    expect(() => configFromEnv({ ...base, SMTP_PORT: '0' })).toThrow(/SMTP_PORT/);
  });

  it('sends every email channel through SMTP when it is set, whatever vendor the channel names', () => {
    const smtp = configFromEnv(base).smtp;
    const resolve = buildResolver({ smtp, resendApiKey: 're_key' });
    expect(resolve({ provider: 'resend-email', config: {} }).name).toBe('smtp-email');
    expect(resolve({ provider: 'smtp-email', config: {} }).name).toBe('smtp-email');
    expect(buildResolver({ resendApiKey: 're_key' })({ provider: 'smtp-email', config: {} }).name).toBe('resend-email');
    expect(buildResolver({})({ provider: 'smtp-email', config: {} }).name).toBe('console');
  });
});

describe('the sender through Resend', () => {
  it('is MAIL_FROM where the seeded channel still says notify@example.com', async () => {
    const bodies: string[] = [];
    const fetchImpl = async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true, status: 200 };
    };
    const resolve = buildResolver({ resendApiKey: 're_key', mailFrom: 'Firma GmbH <rechnung@firma.de>', fetchImpl });
    await resolve({ provider: 'resend-email', config: {} }).send(mail({ config: { from: 'notify@example.com' } }));
    expect(JSON.parse(bodies[0]).from).toBe('Firma GmbH <rechnung@firma.de>');
  });
});

describe('the queue', () => {
  it('gives up at once on a permanent failure, with the server’s reason', async () => {
    const db = openDb(':memory:');
    const channel = Number(db.prepare("INSERT INTO channels (type, name, provider, config, enabled, created_at) VALUES ('email', 'mail', 'smtp-email', '{}', 1, '2026-01-01T00:00:00Z')").run().lastInsertRowid);
    const now = Date.parse('2026-12-12T10:00:00Z');
    const { id } = enqueue(db, { channelId: channel, templateKey: null, to: 'kunde@beispiel.at', subject: 'x', body: 'y', variables: {}, idempotencyKey: null, now }).message;
    const resolve = () => ({ name: 'smtp-email', send: async () => ({ ok: false, permanent: true, error: 'SMTP RCPT TO: 550 5.1.1 User unknown' }) });
    await tick(db, resolve, now, 0);
    expect(db.prepare('SELECT status, attempts, last_error FROM messages WHERE id = ?').get(id)).toEqual({ status: 'dead', attempts: 1, last_error: 'SMTP RCPT TO: 550 5.1.1 User unknown' });
  });
});
