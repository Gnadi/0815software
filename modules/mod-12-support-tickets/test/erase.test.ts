import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { ServiceError, type AccessLevel, type MailMessage } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions } from '../server/auth.js';
import { openDb } from '../server/db.js';
import type { CopyRemover } from '../server/file-copies.js';
import { buildPlatform, noopPlatform, type AttachmentCopy, type PlatformHooks } from '../server/platform.js';
import type { HelpdeskAuthConfig } from '../server/tokens.js';
import type { Dashboard, RequesterErasure, TicketDetail } from '../shared/types.js';

/**
 * Erasing a requester (server/erase.ts): the person goes from every table and
 * from PS-06, the skeleton the figures are folded from stays.
 */

const auth: HelpdeskAuthConfig = { username: 'agent', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false, intakeSecret: 'intake' };
const as = (access: AccessLevel) => `${COOKIE_NAME}=${openSessions(db, auth).create('mia@desk.example', access)}`;
const NOW = Date.parse('2026-10-23T14:00:00Z');
const MIN = 60_000;
/** Whatever says who it was. */
const PERSON = /huber|anna|kunde\.example|geheim|0664/i;

let db: Database.Database;
let app: Express;
let nowMs: number;
let store: Map<string, Buffer>;
/** What PS-06 answers a deletion with, when it is not well. */
let ps06: Error | null;
let inbox: MailMessage[];
let ackFails: boolean;
let audits: { action: string; actor: string; metadata?: Record<string, unknown> }[];

const platform: PlatformHooks = {
  ...noopPlatform,
  notificationConfigured: true,
  async mcpEvent(e) {
    audits.push(e);
  },
  async attachmentStored(c: AttachmentCopy) {
    store.set(`${c.ref}/${c.id}-${c.filename}`, c.bytes);
  },
  async attachmentRemoved(key) {
    if (ps06) throw ps06;
    store.delete(key);
  },
  mailbox: {
    connections: async () => [],
    probe: async () => ({ mailbox: 'INBOX', uidvalidity: 1, exists: 0, unseen: 0 }),
    fetch: async () => ({ mailbox: 'INBOX', uidvalidity: 1, messages: inbox, remaining: 0 }),
    async ack(_id, _validity, uids) {
      if (ackFails) throw new Error('PS-05 is down');
      inbox = [];
      return uids.length;
    },
  },
};

const mail = (uid: number, over: Partial<MailMessage> = {}): MailMessage => ({
  uid, size: 500, body_omitted: false, message_id: `m${uid}@kunde.example`, from: { name: 'Anna Huber', address: 'anna@kunde.example' }, reply_to: null, to: [],
  subject: 'Rechnung Huber', date: null, in_reply_to: null, references: [], text: 'Hier Anna Huber, 0664 123', automated: null, attachments: [], ...over,
});
const send = (method: 'post' | 'put', path: string, values: object = {}, access: AccessLevel = 'manage') => request(app)[method](path).set('Cookie', as(access)).send(values);
const get = async <T>(path: string) => (await request(app).get(path).set('Cookie', as('manage')).expect(200)).body as T;
const poll = () => send('post', '/api/mailbox/poll');
const erase = (email = 'anna@kunde.example') => send('post', '/api/erasures', { email });
const look = async (email = 'anna@kunde.example') => (await send('post', '/api/erasures/preview', { email }).expect(200)).body as RequesterErasure;
const b64 = (text: string) => Buffer.from(text).toString('base64');
/** Every table but the staff's sessions, which each request here adds to. */
const everything = () =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions'").pluck().all() as string[]).map((t) => [
    t,
    db.prepare(`SELECT * FROM "${t}"`).all().map((r) => Object.values(r as object).map((v) => (Buffer.isBuffer(v) ? v.toString('latin1') : v))),
  ]);

async function web(over: object = {}): Promise<{ ref: string; token: string }> {
  return (
    await request(app)
      .post('/api/intake/web')
      .send({ requester_name: 'Anna Huber', requester_email: 'anna@kunde.example', subject: 'Huber: Drucker', body: 'geheim', ...over })
      .expect(201)
  ).body;
}

/** One ticket with everything a ticket can hold, answered after 30 minutes and resolved after 60. */
async function full(): Promise<{ ref: string; token: string }> {
  const t = await web({ attachments: [{ filename: 'pass-huber.txt', content_base64: b64('geheim: Reisepass') }] });
  await send('post', `/api/tickets/${t.ref}/priority`, { priority: 'high' }, 'edit').expect(200);
  nowMs += 30 * MIN;
  await send('post', `/api/tickets/${t.ref}/comment`, { body: 'Sehr geehrte Frau Huber', attachments: [{ filename: 'an-huber.txt', content_base64: b64('Liebe Anna') }] }, 'edit').expect(200);
  await send('post', `/api/tickets/${t.ref}/comment`, { body: 'Anna rief an', visibility: 'internal' }, 'edit').expect(200);
  await send('post', `/api/tickets/${t.ref}/status`, { to: 'pending' }, 'edit').expect(200);
  await request(app).post(`/api/public/tickets/${t.ref}/comment?token=${t.token}`).send({ body: 'Danke, Huber' }).expect(200);
  nowMs += 30 * MIN;
  await send('post', `/api/tickets/${t.ref}/status`, { to: 'resolved' }, 'edit').expect(200);
  await request(app).post(`/api/public/tickets/${t.ref}/rating?token=${t.token}`).send({ score: 2, comment: 'Huber unzufrieden' }).expect(201);
  return t;
}

beforeEach(async () => {
  db = openDb(':memory:');
  nowMs = NOW;
  store = new Map();
  ps06 = null;
  inbox = [];
  ackFails = false;
  audits = [];
  app = createApp({ db, auth, now: () => nowMs, platform });
  await send('put', '/api/settings', { csat: { enabled: true }, mailbox: { enabled: true, connection_id: 7 } }).expect(200);
});

describe('erasing a requester', () => {
  it('is a manager’s, and wants an email address', async () => {
    await send('post', '/api/erasures', { email: 'anna@kunde.example' }, 'edit').expect(403);
    await send('post', '/api/erasures/preview', { email: 'anna@kunde.example' }, 'edit').expect(403);
    await erase('Anna Huber').expect(422);
  });

  it('first shows what would go, and changes nothing', async () => {
    const t = await full();
    const before = everything();
    expect(await look('ANNA@kunde.example')).toEqual({
      open: [], tickets: [t.ref], messages: 3, attachments: 2, ratings: 1, mails: 0, by_mail: false, other_tickets: [], still_named: [], files_pending: 0,
      not_reached: [expect.stringContaining('PS-03')],
    });
    expect(everything()).toEqual(before);
    expect(audits).toEqual([]);
  });

  it('takes the person out of every table and out of PS-06', async () => {
    const t = await full();
    inbox = [mail(1), mail(2, { subject: `Re: [${t.ref}]`, text: 'und noch etwas, Huber' })];
    await poll().expect(200);
    const mailed = db.prepare("SELECT ref FROM tickets WHERE ref <> ?").pluck().get(t.ref) as string;
    for (const ref of [t.ref, mailed]) await send('post', `/api/tickets/${ref}/status`, { to: 'resolved' }).expect(200);
    expect(store.size).toBe(2);

    const { body } = await erase('ANNA@kunde.example').expect(200);
    expect(body).toMatchObject({ tickets: [t.ref, mailed], attachments: 2, mails: 2, files_pending: 0 });
    expect(body.not_reached.join()).toContain('support mailbox');
    expect(JSON.stringify(everything())).not.toMatch(PERSON);
    expect(store.size).toBe(0);
    expect(await get<TicketDetail>(`/api/tickets/${t.ref}`)).toMatchObject({ requester_name: '(erased)', subject: '(erased)', body: '(erased)', erased_by: 'mia@desk.example', allowed_transitions: [] });
    // A second time finds nobody and changes nothing.
    const after = everything();
    expect((await erase().expect(200)).body).toMatchObject({ tickets: [], messages: 0, attachments: 0, mails: 0 });
    const unlogged = (all: typeof after) => all.filter(([table]) => table !== 'change_log');
    expect(unlogged(everything())).toEqual(unlogged(after));
  });

  it('leaves what the figures are folded from: times, status, priority, who worked on it, the score', async () => {
    const t = await full();
    const [dash, ticket] = [await get<Dashboard>('/api/dashboard'), await get<TicketDetail>(`/api/tickets/${t.ref}`)];
    await erase().expect(200);
    const after = await get<TicketDetail>(`/api/tickets/${t.ref}`);
    for (const key of ['ref', 'status', 'priority', 'channel', 'created_at', 'updated_at', 'first_response_at', 'resolved_at', 'sla'] as const) expect(after[key], key).toEqual(ticket[key]);
    expect(after.first_response_at).not.toBeNull();
    const skeleton = (d: TicketDetail) => d.events.map((e) => [e.id, e.type, e.actor_type, e.visibility, e.created_at, e.payload.from, e.payload.to, e.payload.to_priority, e.actor_type === 'agent' ? e.actor : null]);
    expect(skeleton(after)).toEqual(skeleton(ticket));
    const csat = (d: Dashboard) => [d.csat.count, d.csat.average, d.by_status, d.totals];
    expect(csat(await get<Dashboard>('/api/dashboard'))).toEqual(csat(dash));
  });

  it('refuses while one of their tickets is being worked on, and erases none of the others', async () => {
    const done = await full();
    const open = await web();
    expect((await look()).open).toEqual([open.ref]);
    const { body } = await erase().expect(409);
    expect(body.error).toContain(open.ref);
    expect((await get<TicketDetail>(`/api/tickets/${done.ref}`)).requester_name).toBe('Anna Huber');
    await send('post', `/api/tickets/${open.ref}/status`, { to: 'resolved' }).expect(200);
    await erase().expect(200);
  });

  it('makes the status link dead and the ticket final', async () => {
    const t = await full();
    const link = `/api/public/tickets/${t.ref}`;
    await request(app).get(`${link}?token=${t.token}`).expect(200);
    await erase().expect(200);
    await request(app).get(`${link}?token=${t.token}`).expect(404);
    await request(app).post(`${link}/comment?token=${t.token}`).send({ body: 'hallo?' }).expect(404);
    await request(app).post(`${link}/rating?token=${t.token}`).send({ score: 5 }).expect(404);
    await send('post', `/api/tickets/${t.ref}/status`, { to: 'open' }).expect(409);
    await send('post', `/api/tickets/${t.ref}/priority`, { priority: 'low' }).expect(409);
    await send('post', `/api/tickets/${t.ref}/assign`, { assignee_id: null }).expect(409);
    await send('post', `/api/tickets/${t.ref}/comment`, { body: 'Frau Huber rief an' }).expect(409);
    await send('post', `/api/tickets/${t.ref}/suggest-reply`).expect(409);
  });

  it('a later mail opens a new ticket, even as a reply to the erased one; the erased mail does not come back', async () => {
    inbox = [mail(1)];
    ackFails = true; // taken over, but the mailbox does not know yet
    await poll().expect(502);
    const [ref] = db.prepare('SELECT ref FROM tickets').pluck().all() as string[];
    await send('post', `/api/tickets/${ref}/status`, { to: 'resolved' }).expect(200);
    await erase().expect(200);
    ackFails = false;
    inbox = [mail(1), mail(9, { subject: `Re: [${ref}] noch da?` })];
    expect((await poll().expect(200)).body).toMatchObject({ duplicates: 1, taken: [{ action: 'created' }] });
    expect(db.prepare('SELECT requester_email FROM tickets ORDER BY id').pluck().all()).toEqual(['(erased)', 'anna@kunde.example']);
  });

  it('finds somebody whose mail asked for answers elsewhere', async () => {
    inbox = [mail(1, { reply_to: { name: null, address: 'buero@kunde.example' } })];
    await poll().expect(200);
    db.prepare("INSERT INTO ticket_events (ticket_id, type, actor, actor_type, payload, created_at) VALUES (1, 'status_change', 'mia@desk.example', 'agent', '{\"to\":\"closed\"}', '2026-10-23T14:00:00Z')").run();
    expect((await erase().expect(200)).body.tickets).toHaveLength(1);
    expect(JSON.stringify(everything())).not.toMatch(PERSON);
  });

  it('on somebody else’s ticket takes only their own words, and says where others name them', async () => {
    const other = await web({ requester_name: 'Bo Lang', requester_email: 'bo@andere.example', subject: 'Login', body: 'geht nicht' });
    inbox = [mail(3, { subject: `Re: [${other.ref}]`, text: 'Ich auch, Huber', attachments: [{ filename: 'huber.txt', content_type: 'text/plain', size: 4, inline: false, content_id: null, content_base64: b64('Anna') }] })];
    await poll().expect(200);
    await send('post', `/api/tickets/${other.ref}/comment`, { body: 'siehe anna@kunde.example', visibility: 'internal' }).expect(200);
    expect(await look()).toMatchObject({ open: [], tickets: [], messages: 1, attachments: 1, other_tickets: [other.ref], still_named: [other.ref] });
    await erase().expect(200);
    const after = await get<TicketDetail>(`/api/tickets/${other.ref}`);
    expect(after).toMatchObject({ requester_name: 'Bo Lang', body: 'geht nicht', erased_at: null });
    const comments = after.events.filter((e) => e.type === 'comment');
    expect(comments[0]).toMatchObject({ actor: '(erased)', payload: { body: '(erased)', other_sender: '(erased)' }, attachments: [] });
    expect(comments[1]!.payload.body).toBe('siehe anna@kunde.example');
    await request(app).get(`/api/public/tickets/${other.ref}?token=${other.token}`).expect(200);
  });

  it('names who did it and when, never whom; a look is not on the record', async () => {
    const t = await full();
    audits = [];
    await look();
    await erase().expect(200);
    expect(audits).toEqual([{ actor: 'mia@desk.example', action: 'requester.erased', resource: 'support:requester', metadata: { tickets: [t.ref], other_tickets: [], attachments: 2 } }]);
    const log = db.prepare("SELECT actor, route, fields FROM change_log WHERE route LIKE '%erasures%'").all();
    expect(log).toEqual([{ actor: 'mia@desk.example', route: 'POST /api/erasures', fields: '["email"]' }]);
  });

  it('is the only thing that may change a timeline, and only its text', async () => {
    await full();
    const change = (sql: string) => () => db.exec(sql);
    expect(change(`UPDATE ticket_events SET payload = '{"body":"anders"}' WHERE type = 'comment'`)).toThrow('append-only');
    expect(change(`UPDATE ticket_events SET payload = '{"to":"closed"}' WHERE type = 'status_change'`)).toThrow('append-only');
    expect(change("UPDATE ticket_events SET actor = 'eva@desk.example'")).toThrow('append-only');
    expect(change("UPDATE ticket_events SET created_at = 'x'")).toThrow('append-only');
    expect(change('UPDATE csat_ratings SET score = 5')).toThrow('append-only');
    expect(change("UPDATE attachments SET content = x'00'")).toThrow('append-only');
  });
});

describe('the copies in PS-06', () => {
  const remover = () => app.locals.copyRemover as CopyRemover;
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => undefined));

  it('are deleted later when PS-06 is away, and the erasure stands', async () => {
    await full();
    ps06 = new Error('connect ECONNREFUSED');
    expect((await erase().expect(200)).body.files_pending).toBe(2);
    expect(db.prepare('SELECT COUNT(*) FROM attachments').pluck().get()).toBe(0);
    expect(store.size).toBe(2);
    expect(await get('/api/settings')).toMatchObject({ files_pending: 2 });
    ps06 = null;
    expect(await remover().run()).toBe(0);
    expect(store.size).toBe(0);
    expect(JSON.stringify(everything())).not.toMatch(PERSON);
  });

  it('one PS-06 refuses does not hold up the others', async () => {
    await full();
    const first = [...store.keys()][0]!;
    const removed = platform.attachmentRemoved!;
    const strict = { ...platform, attachmentRemoved: async (key: string) => (key === first ? Promise.reject(new ServiceError(409, 'held', null)) : removed(key)) };
    app = createApp({ db, auth, now: () => nowMs, platform: strict });
    expect((await erase().expect(200)).body.files_pending).toBe(1);
    expect([...store.keys()]).toEqual([first]);
  });

  it('a copy that was still on its way is deleted when it arrives', async () => {
    let arrive = () => {};
    const slow = { ...platform, attachmentStored: (c: AttachmentCopy) => new Promise<void>((done) => (arrive = () => (void platform.attachmentStored!(c), done()))) };
    app = createApp({ db, auth, now: () => nowMs, platform: slow });
    const sent = web({ attachments: [{ filename: 'huber.txt', content_base64: b64('x') }] });
    await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) FROM attachments').pluck().get()).toBe(1));
    const { ref } = db.prepare('SELECT ref FROM tickets').get() as { ref: string };
    await send('post', `/api/tickets/${ref}/status`, { to: 'resolved' }).expect(200);
    await erase().expect(200);
    arrive();
    await sent;
    expect(store.size).toBe(0);
    expect(remover().pending()).toBe(0);
  });

  it('are asked for by the key they were stored under; one that never was there is no failure', async () => {
    const calls: string[] = [];
    const answers = [404, 200, 500];
    vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${url}`);
      const status = answers.shift()!;
      return { ok: status === 200, status, text: async () => '{}' };
    });
    try {
      const hooks = buildPlatform({ filesUrl: 'http://ps06', serviceToken: 't' });
      await hooks.attachmentRemoved!('TKT-1/1-a.txt');
      await hooks.attachmentRemoved!('TKT-1/1-a.txt');
      await expect(hooks.attachmentRemoved!('TKT-1/1-a.txt')).rejects.toThrow();
      expect(calls[0]).toBe('DELETE http://ps06/api/objects/mod-12-attachments/TKT-1%2F1-a.txt');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('a ticket is on the audit trail without its requester’s address', async () => {
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => (sent.push(init.body), { ok: true, status: 201, text: async () => '{}' }));
  try {
    await buildPlatform({ auditUrl: 'http://ps07' }).ticketCreated({ ref: 'TKT-1', subject: 's', requesterName: 'Anna Huber', requesterEmail: 'anna@kunde.example' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatch(PERSON);
  } finally {
    vi.unstubAllGlobals();
  }
});
