import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { smtpProvider, type SmtpConfig } from '../../server/providers/smtp-email.js';

/**
 * PS-03's SMTP client against a real mail server (Mailpit), not the fake in
 * test/smtp.test.ts: that one speaks the protocol as this code's author read
 * the RFCs, which is exactly what cannot catch a misreading. CI starts three
 * Mailpit servers (.github/workflows/test.yml, job "smtp-live"):
 *
 *   LIVE_SMTP_STARTTLS  port 1025: STARTTLS required, AUTH from a password file
 *   LIVE_SMTP_TLS       port 1465: TLS from the first byte
 *   LIVE_SMTP_PLAIN     port 2525: an internal relay, no TLS, no AUTH, and
 *                       only recipients at firma.test accepted
 *
 * each as "<smtp port>:<api port>", and checks every mail arrived as sent
 * through Mailpit's API. The certificate is test/fixtures/smtp-test.crt, the
 * company's own authority as far as this client knows. Skipped where those
 * variables are not set — the same gate as the vendor suite beside it.
 */
const servers = {
  starttls: process.env.LIVE_SMTP_STARTTLS,
  tls: process.env.LIVE_SMTP_TLS,
  plain: process.env.LIVE_SMTP_PLAIN,
};
const CA = readFileSync(fileURLToPath(new URL('../fixtures/smtp-test.crt', import.meta.url)), 'utf8');
const USER = 'rechnung@firma.test';
const PASSWORD = 'geheim-1234';

const ports = (spec: string) => {
  const [smtp, api] = spec.split(':').map(Number);
  return { smtp, api };
};

const config = (spec: string, over: Partial<SmtpConfig> = {}): SmtpConfig => ({
  host: '127.0.0.1',
  port: ports(spec).smtp,
  security: 'starttls',
  user: USER,
  password: PASSWORD,
  from: 'Firma GmbH <rechnung@firma.test>',
  ca: CA,
  clientName: 'ps03.firma.internal',
  timeoutMs: 10_000,
  ...over,
});

interface Summary {
  ID: string;
  Subject: string;
  From: { Name: string; Address: string };
  To: { Address: string }[];
}

/** The mail with this subject, as Mailpit received it: summary, HTML body, headers. */
async function received(spec: string, subject: string) {
  const api = `http://127.0.0.1:${ports(spec).api}/api/v1`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const list = (await (await fetch(`${api}/messages`)).json()) as { messages: Summary[] };
    const hit = list.messages.find((m) => m.Subject === subject);
    if (hit) {
      const message = (await (await fetch(`${api}/message/${hit.ID}`)).json()) as { HTML: string };
      const headers = (await (await fetch(`${api}/message/${hit.ID}/headers`)).json()) as Record<string, string[]>;
      return { summary: hit, html: message.HTML, headers };
    }
    if (Date.now() > deadline) throw new Error(`no mail "${subject}" arrived at the server`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const unique = (what: string) => `${what} ${Date.now().toString(36)}`;
const mail = (subject: string, to = 'kunde@firma.test') => ({
  channelType: 'email' as const,
  to,
  subject,
  body: '<p>Grüß Gott, anbei Ihre Rechnung über 1.234,56 €.</p>',
  config: {},
});

describe.skipIf(!servers.starttls)('PS-03 · live SMTP with STARTTLS and AUTH', () => {
  it('delivers a mail whose sender, recipient, encoded subject and body arrive as sent', async () => {
    const subject = unique('Ihre Rechnung RE-2026-0042 — Größe');
    const outcome = await smtpProvider(config(servers.starttls!)).send(mail(subject));
    expect(outcome, outcome.error).toMatchObject({ ok: true });
    const got = await received(servers.starttls!, subject);
    expect(got.summary.From).toEqual({ Name: 'Firma GmbH', Address: 'rechnung@firma.test' });
    expect(got.summary.To.map((t) => t.Address)).toEqual(['kunde@firma.test']);
    expect(got.html).toContain('Grüß Gott, anbei Ihre Rechnung über 1.234,56 €.');
    expect(got.headers['Message-Id']?.[0] ?? got.headers['Message-ID']?.[0]).toMatch(/^<.+@.+>$/);
  });

  it('is refused for a wrong password, for good — the queue does not retry it', async () => {
    const outcome = await smtpProvider(config(servers.starttls!, { password: 'falsch' })).send(mail(unique('wrong password')));
    expect(outcome).toMatchObject({ ok: false, permanent: true });
  });

  it('does not trust the server without the company’s authority', async () => {
    const outcome = await smtpProvider(config(servers.starttls!, { ca: null })).send(mail(unique('untrusted')));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/certificate/i);
  });
});

describe.skipIf(!servers.tls)('PS-03 · live SMTP over TLS from the first byte', () => {
  it('delivers on the implicit-TLS port', async () => {
    const subject = unique('implicit TLS');
    const outcome = await smtpProvider(config(servers.tls!, { security: 'tls' })).send(mail(subject));
    expect(outcome, outcome.error).toMatchObject({ ok: true });
    expect((await received(servers.tls!, subject)).summary.Subject).toBe(subject);
  });
});

describe.skipIf(!servers.plain)('PS-03 · live SMTP to an internal relay', () => {
  it('delivers without TLS and without signing in, where that was chosen', async () => {
    const subject = unique('relay');
    const outcome = await smtpProvider(config(servers.plain!, { security: 'none', user: null, password: null, ca: null })).send(mail(subject));
    expect(outcome, outcome.error).toMatchObject({ ok: true });
    expect((await received(servers.plain!, subject)).summary.Subject).toBe(subject);
  });

  it('refuses STARTTLS mode against a server that does not offer it, rather than send in the clear', async () => {
    const outcome = await smtpProvider(config(servers.plain!, { user: null, password: null })).send(mail(unique('no starttls')));
    expect(outcome).toMatchObject({ ok: false, permanent: true });
  });

  it('marks a recipient the server rejects as dead, with the server’s reason', async () => {
    const outcome = await smtpProvider(config(servers.plain!, { security: 'none', user: null, password: null, ca: null })).send(mail(unique('rejected'), 'jemand@anderswo.test'));
    expect(outcome).toMatchObject({ ok: false, permanent: true });
    expect(outcome.error).toMatch(/5\d\d/);
  });
});
