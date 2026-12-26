import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { speakAtHome } from '../server/language.js';
import { buildPlatform } from '../server/platform.js';
import { moduleSummary } from '../server/summary.js';
import { translatorFor } from '../shared/locales/index.js';

/** What is particular to this module's German (docs/LANGUAGES.md): the mails to requesters, and that a ticket's state stays data. */

const auth = { username: 'agent', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false, intakeSecret: 'i' };

let hub: Server;
let mails: { subject: string; body: string }[];

beforeEach(async () => {
  mails = [];
  hub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (raw) mails.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":1}');
    });
  });
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r));
});
afterEach(async () => {
  await speakAtHome('en');
  await new Promise<void>((r) => hub.close(() => r()));
});

async function desk() {
  const db = openDb(':memory:');
  const platform = buildPlatform({ notificationUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, serviceToken: 't' });
  const app = createApp({ db, auth, platform, publicBaseUrl: 'https://desk.test' });
  const agent = request.agent(app);
  await agent.post('/api/login').send({ username: 'agent', password: 'pw' }).expect(200);
  await agent.put('/api/settings').send({ csat: { enabled: true, invite_by_email: true }, reply_by_email: true }).expect(200);
  const { ref } = (await request(app).post('/api/intake/web').send({ requester_name: 'Kim Muster', requester_email: 'kim@example.test', subject: 'Printer', body: 'Broken', priority: 'low' }).expect(201)).body as { ref: string };
  await agent.post(`/api/tickets/${ref}/comment`).send({ body: 'Our own words.', visibility: 'public', attachments: [{ filename: 'a.txt', content_type: 'text/plain', content_base64: 'YQ==' }] }).expect(200);
  await agent.post(`/api/tickets/${ref}/status`).send({ to: 'resolved' }).expect(200);
  return { db, agent, ref };
}

describe('the mails to a requester', () => {
  it('are in the language of the company, the words of agent and requester as they were written', async () => {
    await speakAtHome('de');
    const { ref } = await desk();
    expect(mails.map((m) => m.subject)).toEqual([`Ihre Anfrage ist eingegangen [${ref}]`, `Re: [${ref}] Printer`, `Wie zufrieden sind Sie? [${ref}]`]);
    expect(mails[0]!.body).toMatch(new RegExp(`^Guten Tag Kim Muster,\\n\\nIhre Anfrage „Printer“ ist unter ${ref} eingetragen\\. Wir melden uns bei Ihnen\\.\\n\\nDen Stand sehen Sie hier: https://desk\\.test/ticket/`));
    expect(mails[1]!.body).toMatch(new RegExp(`^Our own words\\.\\n\\nAuf Ihrer Statusseite angehängt: a\\.txt\\n\\n—\\nIhre Anfrage ${ref}: https://desk\\.test/`));
    expect(mails[2]!.body).toMatch(/Ein Klick genügt:\n\nhttps:\/\/desk\.test\/\S+#rating\n\nVielen Dank\.$/);
  });

  it('read as before without the setting', async () => {
    const { ref } = await desk();
    expect(mails.map((m) => m.subject)).toEqual([`We received your request [${ref}]`, `Re: [${ref}] Printer`, `How did we do? [${ref}]`]);
    expect(mails[0]!.body).toMatch(new RegExp(`^Hi Kim Muster,\\n\\nyour request "Printer" is logged as ${ref}\\. We'll be in touch\\.\\n\\nFollow it here: https://desk\\.test/`));
    expect(mails[1]!.body).toMatch(new RegExp(`^Our own words\\.\\n\\nAttached on your status page: a\\.txt\\n\\n—\\nYour request ${ref}: https://desk\\.test/`));
    expect(mails[2]!.body).toMatch(new RegExp(`^Hi Kim Muster,\\n\\nyour request "Printer" \\(${ref}\\) is resolved\\. Would you tell us how we did\\? It takes one click:\\n\\nhttps://desk\\.test/\\S+#rating\\n\\nThank you\\.$`));
  });
});

describe('a ticket in a German company', () => {
  it('keeps status, priority and channel as data', async () => {
    await speakAtHome('de');
    const { agent, ref } = await desk();
    expect((await agent.get(`/api/tickets/${ref}`)).body).toMatchObject({ status: 'resolved', priority: 'low', channel: 'web' });
  });

  it('has its refusals and the board of a shell said in German', async () => {
    const de = await translatorFor('de');
    expect(de.said('Ticket is already pending')).toBe('Das Ticket ist schon wartend');
    expect(de.said('Ticket is already low priority')).toBe('Das Ticket hat schon die Priorität „niedrig“');
    expect(de.said('bounce (mailer-daemon@example.test)')).toBe('unzustellbar (mailer-daemon@example.test)');

    const { db, agent, ref } = await desk();
    await agent.post(`/api/tickets/${ref}/status`).send({ to: 'open' }).expect(200);
    const badge = moduleSummary(db).lists[0]!.items[0]!.badge!;
    expect(badge).toBe('LOW PRIORITY');
    expect(de.said(badge)).toBe('NIEDRIGE PRIORITÄT');
  });
});
