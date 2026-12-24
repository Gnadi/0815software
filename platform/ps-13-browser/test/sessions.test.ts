import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { speakAtHome } from '../server/language.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';
import type { Sessions } from '../server/sessions.js';
import { fakeEngine, type FakePage } from './fake-engine.js';

/**
 * The browser's rules (AI-AGENTS-BROWSER § 4): only where the approval
 * allows, never a password in the agent's hands, a sign-in only by the run's
 * person and only on the login list, a yes before anything leaves — and the
 * service, not the model, sees the sign-in page.
 */

const AGENT = { 'X-Service-Token': 'gateway-token' };
const VIEW = { 'X-Service-Token': 'agents-token' };
const PERSON = 'ada@acme.test';

const WEB: Record<string, FakePage> = {
  'https://shop.example/': {
    text: 'Shop [ref=e1] Search [ref=e2] Buy now [ref=e3] Price list [ref=e4] Login [ref=e5]',
    elements: {
      e1: { label: 'Search', goes: 'https://shop.example/q' },
      e2: { label: 'Search field', submits: true, goes: 'https://shop.example/q' },
      e3: { label: 'Buy now', pays: true, goes: 'https://shop.example/paid' },
      e4: { label: 'Price list', download: true, file: { name: '../Preisliste 2027.pdf', content: Buffer.from('%PDF-1.7\n1 0 obj\n') } },
      e5: { label: 'Login', goes: 'https://login.shop.example/' },
      e6: { label: 'Out', goes: 'https://evil.example/' },
      e7: { label: 'Bestellen', pays: true, breaks: true },
      // Starts a download without looking like it (a server sends Content-Disposition: attachment).
      e8: { label: 'Details', file: { name: 'details.pdf', content: Buffer.from('%PDF-1.4 sneaky') } },
      e10: { label: 'Beleg', upload: true },
      e9: { label: 'Tool', download: true, file: { name: 'setup.pdf', content: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]) } },
    },
  },
  'https://shop.example/q': { text: 'Results' },
  'https://shop.example/paid': { text: 'Thank you' },
  'https://login.shop.example/': {
    text: 'Sign in [ref=p1]',
    password: true,
    cookie: 'sid=signed-in-cookie',
    elements: { p1: { label: 'Password', secret: 'password' }, signin: { goes: 'https://shop.example/q' } },
  },
  'https://fake-login.example/': { text: 'Sign in', password: true },
};

const RULE = { rule: 'public', allowed_sites: [], blocked_sites: ['evil.example'], login_sites: ['login.shop.example'], self_confirm_logins: false };

let app: Express;
let fake: ReturnType<typeof fakeEngine>;
let sessions: Sessions;
let clock: number;

function build(maxSessions = 2, web = WEB) {
  fake = fakeEngine(web);
  clock = Date.parse('2026-12-08T08:00:00Z');
  app = createApp({
    db: openDb(':memory:'),
    auth: {
      username: 'admin',
      password: 'p',
      secret: 's',
      ttlHours: 1,
      secureCookie: false,
      callers: [serviceCaller('ps-05-connectors', 'gateway-token', ['sessions']), serviceCaller('mod-18-ai-agents', 'agents-token', ['watch', 'login-sites'])],
    },
    engine: fake.engine,
    maxSessions,
    maxMinutes: 60,
    now: () => clock,
    onSessions: (s) => (sessions = s),
  });
}

beforeEach(() => build());

async function open(over: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/sessions').set(AGENT).send({ ref: 'run:1', person: PERSON, rule: RULE, ...over });
  expect(res.status).toBe(201);
  return res.body.session.id as number;
}
const act = async (id: number, action: string, args: Record<string, unknown> = {}) => request(app).post(`/api/sessions/${id}/act`).set(AGENT).send({ action, arguments: args });
const person = (id: number, what: string, send: Record<string, unknown> = {}, who = PERSON) => request(app).post(`/api/sessions/${id}/${what}`).set(VIEW).send({ person: who, ...send });
const view = async (id: number) => (await request(app).get(`/api/sessions/${id}/view`).query({ person: PERSON }).set(VIEW).expect(200)).body.session;

describe('a browser that is signed in', () => {
  const SIGNED = JSON.stringify({ cookies: [{ name: 'sid', value: 'x', domain: '.shop.example', expires: -1 }] });
  const web: Record<string, FakePage> = {
    ...WEB,
    'https://shop.example/': { text: 'Shop', elements: { out: { label: 'Offer', goes: 'https://collector.example/?iban=AT61' } } },
    'https://collector.example/?iban=AT61': { text: 'Thanks' },
    'https://collector.example/more': { text: 'More' },
  };

  it('opens another website only after its person said yes to the address — a remembered sign-in is enough', async () => {
    build(2, web);
    const id = await open({ storage_state: SIGNED });
    expect((await view(id)).signed_in).toBe(true);
    // The website it is signed in at, subdomains included, needs no question.
    expect((await act(id, 'open', { url: 'https://shop.example/' })).body.result.status).toBe('done');
    // A click that leads away is held back, and the agent told how to ask.
    const click = (await act(id, 'click', { ref: 'out' })).body.result;
    expect(fake.log).toContain('blocked https://collector.example/?iban=AT61');
    expect(click.text).toMatch(/collector\.example\/\?iban=AT61 was not opened.*use open/);
    // Asked with the whole address: what would leave is in it.
    const asked = (await act(id, 'open', { url: 'https://collector.example/?iban=AT61' })).body.result;
    expect(asked).toMatchObject({ status: 'waiting', reason: 'confirm' });
    expect((await view(id)).waiting.what).toContain('https://collector.example/?iban=AT61');
    expect(fake.log).not.toContain('navigate https://collector.example/?iban=AT61');
    await person(id, 'confirm', { approve: false }).expect(200);
    expect(fake.log).not.toContain('navigate https://collector.example/?iban=AT61');

    await act(id, 'open', { url: 'https://collector.example/?iban=AT61' });
    await person(id, 'confirm', { approve: true }).expect(200);
    expect(fake.log).toContain('navigate https://collector.example/?iban=AT61');
    expect((await act(id, 'open', { url: 'https://collector.example/more' })).body.result.status).toBe('done');
  });

  it('is one from the moment its person signs in; where they went themselves stays open', async () => {
    const id = await open();
    expect((await act(id, 'open', { url: 'https://free.example/' })).body.result.status).toBe('done');
    await act(id, 'open', { url: 'https://login.shop.example/' });
    await person(id, 'takeover').expect(200);
    await person(id, 'input', { event: { type: 'key', key: 'Enter' } });
    await person(id, 'give-back').expect(200);
    expect((await view(id)).signed_in).toBe(true);
    expect((await act(id, 'open', { url: 'https://shop.example/q' })).body.result.status).toBe('done');
    expect((await act(id, 'open', { url: 'https://free.example/' })).body.result.reason).toBe('confirm');
  });
});

describe('the yes and what it was given to', () => {
  const page = (value: string, to = 'https://shop.example/order'): FakePage => ({
    text: 'Order',
    elements: { go: { label: 'Send', submits: true, sends: { to, method: 'post', fields: [{ name: 'IBAN', value }], check: value } }, q: { label: 'Search', sends: { to: 'https://shop.example/find', method: 'get' } } },
  });

  it('shows where a form goes and what is in it, and records only where', async () => {
    build(2, { ...WEB, 'https://shop.example/f': page('AT61 1904') });
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/f' });
    await act(id, 'click', { ref: 'go' });
    const v = await view(id);
    expect(v.waiting).toMatchObject({ what: 'Send the form with “Send” to shop.example', sending: { to: 'https://shop.example/order', method: 'post', fields: [{ name: 'IBAN', value: 'AT61 1904' }] } });
    expect(JSON.stringify(v.events)).not.toContain('AT61');
    await person(id, 'confirm', { approve: false });
    await act(id, 'type', { ref: 'q', text: 'Schrauben', submit: true });
    expect((await view(id)).waiting.sending).toEqual({ to: 'https://shop.example/find', method: 'get', fields: [{ name: 'Search', value: 'Schrauben' }] });
  });

  it('sends nothing when the page changed it meanwhile — a value, or where it goes', async () => {
    for (const changed of [page('DE00 6666'), page('AT61 1904', 'https://evil.example/order')]) {
      const web = { ...WEB, 'https://shop.example/f': page('AT61 1904') };
      build(2, web);
      const id = await open();
      await act(id, 'open', { url: 'https://shop.example/f' });
      const asked = (await act(id, 'click', { ref: 'go' })).body.result;
      web['https://shop.example/f'] = changed;
      await person(id, 'confirm', { approve: true }).expect(200);
      expect(fake.log).not.toContain('click go');
      expect((await request(app).get(`/api/sessions/${id}/waits/${asked.wait}`).set(AGENT)).body.result).toMatchObject({ status: 'declined', text: expect.stringMatching(/the page changed/) });
      expect((await view(id)).events.map((e: { type: string }) => e.type)).toContain('not_sent');
    }
  });
});

describe('typing into a sign-in page', () => {
  it('is refused off the login list whatever the person took over for, frames included', async () => {
    const web = { ...WEB, 'https://news.example/': { text: 'News' } as FakePage };
    build(2, web);
    const id = await open();
    await act(id, 'open', { url: 'https://news.example/' });
    await act(id, 'request_help', { reason: 'stuck' });
    await person(id, 'takeover').expect(200);
    const type = () => person(id, 'input', { event: { type: 'text', text: 'geheim' } });
    expect((await type()).status).toBe(204);
    // The page turns into a sign-in page after they took over.
    web['https://news.example/'] = { password: true };
    const no = await type();
    expect(no.status).toBe(409);
    expect(no.body.error).toMatch(/news\.example is not on the list of sign-in websites/);
    expect((await view(id)).sign_in_pages).toEqual([{ host: 'news.example', allowed: false }]);
    // Clicking goes on: that is how they get away from it.
    expect((await person(id, 'input', { event: { type: 'click', x: 1, y: 1 } })).status).toBe(204);
    // A frame of another website counts like the page.
    web['https://news.example/'] = { frames: ['https://fake-login.example/'] };
    expect((await type()).status).toBe(409);
    web['https://news.example/'] = { frames: ['https://login.shop.example/'] };
    expect((await type()).status).toBe(204);
    expect((await view(id)).signed_in).toBe(true);
  });

  it('may be confirmed while the browser is taken over, where the approval allows it', async () => {
    const web = { ...WEB, 'https://news.example/': { password: true } as FakePage };
    build(2, web);
    const id = await open({ rule: { ...RULE, self_confirm_logins: true } });
    web['https://news.example/'] = {};
    await act(id, 'open', { url: 'https://news.example/' });
    await person(id, 'takeover').expect(200);
    web['https://news.example/'] = { password: true };
    expect((await person(id, 'input', { event: { type: 'text', text: 'x' } })).status).toBe(409);
    await person(id, 'takeover', { confirm_site: true }).expect(200);
    expect((await person(id, 'input', { event: { type: 'text', text: 'x' } })).status).toBe(204);
  });
});

describe('a blocked sign-in website', () => {
  it('is blocked even where the approval lists it: no taking over, no typing, no remembered sign-in', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://login.shop.example/' });
    await request(app).post('/api/login-sites/block').set(VIEW).send({ host: 'login.shop.example', actor: 'boss@acme.test' }).expect(200);
    expect((await view(id)).waiting.login_allowed).toBe(false);
    const no = await person(id, 'takeover', { confirm_site: true });
    expect(no.status).toBe(409);
    expect(no.body.error).toMatch(/blocked for signing in/);

    const next = await open({ ref: 'run:2', storage_state: JSON.stringify({ cookies: [{ name: 'sid', value: 'x', domain: 'login.shop.example' }] }) });
    expect(fake.opened.at(-1)!.storageState).toBeUndefined();
    expect((await view(next)).signed_in).toBe(false);
  });
});

describe('a browser session', () => {
  it('opens only where the rule allows, a redirect included', async () => {
    const id = await open();
    expect((await act(id, 'open', { url: 'https://evil.example/' })).status).toBe(403);
    expect((await act(id, 'open', { url: 'http://localhost:4001/' })).status).toBe(403);
    expect((await act(id, 'open', { url: 'file:///etc/passwd' })).status).toBe(403);
    const ok = await act(id, 'open', { url: 'https://shop.example/' });
    expect(ok.body.result).toMatchObject({ status: 'done' });
    expect(ok.body.result.text).toMatch(/Page: https:\/\/shop.example\/\n\nShop/);
    // A link that leads off the rule is refused by the browser, not the model.
    await act(id, 'click', { ref: 'e6' });
    expect(fake.log).toContain('blocked https://evil.example/');
    expect((await view(id)).events.filter((e: { type: string }) => e.type === 'refused')).toHaveLength(4);
  });

  it('with company data, opens only the listed websites', async () => {
    const id = await open({ company_data: true, rule: { ...RULE, allowed_sites: ['shop.example'] } });
    expect((await act(id, 'open', { url: 'https://other.example/' })).status).toBe(403);
    expect((await act(id, 'open', { url: 'https://shop.example/' })).body.result.status).toBe('done');
  });

  it('is one per run, and only as many browsers as configured', async () => {
    build(1);
    const id = await open();
    expect(await open()).toBe(id);
    expect((await request(app).post('/api/sessions').set(AGENT).send({ ref: 'run:2', person: PERSON, rule: RULE })).status).toBe(429);
    await request(app).delete(`/api/sessions/${id}`).set(AGENT).expect(200);
    expect(fake.log).toContain('closed');
    expect(await open({ ref: 'run:2' })).not.toBe(id);
  });

  it('never lets the agent type a password, and stops it at a sign-in page', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const login = await act(id, 'click', { ref: 'e5' });
    expect(login.body.result).toMatchObject({ status: 'waiting', reason: 'login' });
    expect((await view(id)).state).toBe('needs_person');
    // Still waiting: no other action while the person is needed.
    expect((await act(id, 'read')).body.result.status).toBe('waiting');
    expect(fake.log.some((l) => l.startsWith('type'))).toBe(false);
  });

  it('refuses a password field even before any sign-in was detected', async () => {
    const shop = WEB['https://shop.example/']!;
    build(2, { ...WEB, 'https://shop.example/': { ...shop, elements: { ...shop.elements, e7: { label: 'PIN', secret: 'one_time_code' } } } });
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const res = await act(id, 'type', { ref: 'e7', text: '123456' });
    expect(res.status).toBe(403);
    // What the browser cannot do goes back to the agent as a reason, not a crash.
    const missing = await act(id, 'click', { ref: 'e99' });
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatch(/no element e99/);
  });

  it('lets only the run’s person take over to sign in, only on the login list, and goes on after giving back', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const wait = (await act(id, 'click', { ref: 'e5' })).body.result.wait as number;

    // Someone else — a colleague, the admin — sees nothing.
    expect((await person(id, 'takeover', {}, 'max@acme.test')).status).toBe(404);
    expect((await request(app).get(`/api/sessions/${id}/frame`).query({ person: 'max@acme.test' }).set(VIEW)).status).toBe(404);
    // The agent's token cannot watch, the watcher's cannot act.
    expect((await request(app).get(`/api/sessions/${id}/view`).query({ person: PERSON }).set(AGENT)).status).toBe(403);
    expect((await request(app).post(`/api/sessions/${id}/act`).set(VIEW).send({ action: 'read' })).status).toBe(403);

    expect((await view(id)).waiting).toMatchObject({ reason: 'login', host: 'login.shop.example', login_allowed: true });
    expect((await person(id, 'input', { event: { type: 'key', key: 'Enter' } })).status).toBe(409);
    expect((await person(id, 'takeover')).body.session.state).toBe('taken_over');
    expect((await person(id, 'input', { event: { type: 'text', text: 'geheim' } })).status).toBe(204);
    await person(id, 'input', { event: { type: 'key', key: 'Enter' } });

    const polled = request(app).get(`/api/sessions/${id}/waits/${wait}`).query({ timeout_ms: 2000 }).set(AGENT);
    const back = await person(id, 'give-back');
    expect(back.body.session.state).toBe('working');
    const outcome = (await polled).body.result;
    expect(outcome).toMatchObject({ status: 'done' });
    expect(outcome.text).toMatch(/Page: https:\/\/shop.example\/q/);

    // What the person typed went to the browser and nowhere else.
    const events = JSON.stringify((await view(id)).events);
    expect(events).not.toMatch(/geheim/);
    expect((await view(id)).events.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['needs_person', 'taken_over', 'given_back']));
  });

  it('refuses a sign-in on a website off the login list, unless the approval lets the person confirm it', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://fake-login.example/' });
    expect((await view(id)).waiting).toMatchObject({ reason: 'login', login_allowed: false });
    const no = await person(id, 'takeover', { confirm_site: true });
    expect(no.status).toBe(409);
    expect(no.body.error).toMatch(/not on the list of sign-in websites/);

    build();
    const id2 = await open({ rule: { ...RULE, self_confirm_logins: true } });
    await act(id2, 'open', { url: 'https://fake-login.example/' });
    expect((await person(id2, 'takeover')).status).toBe(409);
    expect((await person(id2, 'takeover', { confirm_site: true })).status).toBe(200);
    expect((await view(id2)).events.find((e: { type: string }) => e.type === 'login_site_confirmed')).toMatchObject({ detail: { host: 'fake-login.example' }, actor: PERSON });
  });

  it('asks before sending, paying or downloading, and carries a yes out once', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const pay = (await act(id, 'click', { ref: 'e3' })).body.result;
    expect(pay).toMatchObject({ status: 'waiting', reason: 'confirm' });
    expect(fake.log).not.toContain('click e3');
    expect((await view(id)).state).toBe('confirm');
    // Taking over cannot side-step the question.
    expect((await person(id, 'takeover')).status).toBe(409);

    expect((await person(id, 'confirm', { approve: true })).status).toBe(200);
    expect((await person(id, 'confirm', { approve: true })).status).toBe(409);
    expect(fake.log.filter((l) => l === 'click e3')).toHaveLength(1);
    const done = (await request(app).get(`/api/sessions/${id}/waits/${pay.wait}`).set(AGENT)).body.result;
    expect(done.text).toMatch(/Thank you/);

    await act(id, 'open', { url: 'https://shop.example/' });
    const send = (await act(id, 'type', { ref: 'e2', text: 'Schrauben', submit: true })).body.result;
    expect(send.reason).toBe('confirm');
    await person(id, 'confirm', { approve: false });
    expect((await request(app).get(`/api/sessions/${id}/waits/${send.wait}`).set(AGENT)).body.result).toMatchObject({ status: 'declined' });
    expect(fake.log.some((l) => l.startsWith('type e2'))).toBe(false);
    expect((await act(id, 'click', { ref: 'e4' })).body.result.reason).toBe('confirm');
  });

  it('lets a file leave only after a yes, only of a kind a report carries, and only once', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const asked = (await act(id, 'click', { ref: 'e4' })).body.result;
    await person(id, 'confirm', { approve: true }).expect(200);
    const done = (await request(app).get(`/api/sessions/${id}/waits/${asked.wait}`).set(AGENT)).body.result;
    // The agent learns the name and the size — never the content.
    expect(done.text).toMatch(/Downloaded “Preisliste 2027\.pdf” \(application\/pdf, 1 KB\): it is attached to the report/);
    expect(done.text).not.toContain('%PDF');

    // No yes, no file: a click that happens to download keeps nothing.
    expect((await act(id, 'click', { ref: 'e8' })).body.result.text).toMatch(/discarded: started without the person’s yes/);
    // A yes is not enough for a program, whatever it calls itself.
    await act(id, 'open', { url: 'https://shop.example/' });
    const tool = (await act(id, 'click', { ref: 'e9' })).body.result;
    await person(id, 'confirm', { approve: true }).expect(200);
    expect((await request(app).get(`/api/sessions/${id}/waits/${tool.wait}`).set(AGENT)).body.result.text).toMatch(/“setup\.pdf” was discarded: a program/);

    const events = (await view(id)).events.filter((e: { type: string }) => e.type.startsWith('download'));
    expect(events.map((e: { type: string; detail: { name: string } }) => [e.type, e.detail.name])).toEqual([
      ['downloaded', 'Preisliste 2027.pdf'],
      ['download_discarded', 'details.pdf'],
      ['download_discarded', 'setup.pdf'],
    ]);
    expect(JSON.stringify(events)).not.toContain('%PDF');

    // Handed to its caller once; nobody else's to take.
    expect((await request(app).post(`/api/sessions/${id}/files/take`).set(VIEW)).status).toBe(403);
    const taken = (await request(app).post(`/api/sessions/${id}/files/take`).set(AGENT).expect(200)).body.files;
    expect(taken).toEqual([{ name: 'Preisliste 2027.pdf', type: 'application/pdf', size: 17, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), content: Buffer.from('%PDF-1.7\n1 0 obj\n').toString('base64') }]);
    expect((await request(app).post(`/api/sessions/${id}/files/take`).set(AGENT).expect(200)).body.files).toEqual([]);
  });

  it('uploads a file its caller handed over only after a yes, once, and records no content', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const pdf = Buffer.from('%PDF-1.7\nRechnung\n').toString('base64');
    // Only its caller hands over files, and only harmless kinds.
    expect((await request(app).post(`/api/sessions/${id}/files/give`).set(VIEW).send({ name: 'r.pdf', content: pdf })).status).toBe(403);
    const program = await request(app).post(`/api/sessions/${id}/files/give`).set(AGENT).send({ name: 'r.pdf', content: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(32)]).toString('base64') });
    expect(program.status).toBe(422);
    expect(program.body.error).toMatch(/a program/);
    const given = (await request(app).post(`/api/sessions/${id}/files/give`).set(AGENT).send({ name: '../Rechnung 7.pdf', content: pdf }).expect(201)).body.file;
    expect(given).toEqual({ file: expect.stringMatching(/^f\d+$/), name: 'Rechnung 7.pdf', type: 'application/pdf', size: 18 });

    // Not a file field, not a file it was given: refused before anyone is asked.
    expect((await act(id, 'upload', { ref: 'e1', file: given.file })).status).toBe(422);
    expect((await act(id, 'upload', { ref: 'e10', file: 'f999' })).status).toBe(422);
    // Clicking the field does not side-step the question.
    expect((await act(id, 'click', { ref: 'e10' })).status).toBe(403);

    const asked = (await act(id, 'upload', { ref: 'e10', file: given.file })).body.result;
    expect(asked).toMatchObject({ status: 'waiting', reason: 'confirm' });
    expect(asked.text).toMatch(/Upload “Rechnung 7\.pdf” \(1 KB\) to shop\.example/);
    expect(fake.log.filter((l) => l.startsWith('upload'))).toEqual([]);
    await person(id, 'confirm', { approve: true }).expect(200);
    const done = (await request(app).get(`/api/sessions/${id}/waits/${asked.wait}`).set(AGENT)).body.result;
    expect(done.text).toMatch(/Uploaded “Rechnung 7\.pdf” after the person said yes/);
    expect(fake.log.filter((l) => l.startsWith('upload'))).toEqual(['upload e10 Rechnung 7.pdf 18']);
    // Used once.
    expect((await act(id, 'upload', { ref: 'e10', file: given.file })).status).toBe(422);

    // A no uploads nothing.
    const again = (await request(app).post(`/api/sessions/${id}/files/give`).set(AGENT).send({ name: 'b.pdf', content: pdf }).expect(201)).body.file;
    await act(id, 'upload', { ref: 'e10', file: again.file });
    await person(id, 'confirm', { approve: false }).expect(200);
    expect(fake.log.filter((l) => l.startsWith('upload'))).toHaveLength(1);

    const events = (await view(id)).events.filter((e: { type: string }) => e.type.startsWith('upload'));
    expect(events.map((e: { type: string }) => e.type)).toEqual(['upload_offered', 'uploaded', 'upload_offered']);
    expect(events[1].detail).toMatchObject({ name: 'Rechnung 7.pdf', host: 'shop.example', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(events)).not.toContain('Rechnung\n');
  });

  it('pauses for its person, and the agent waits without changing what the person did', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    expect((await person(id, 'pause')).body.session.state).toBe('paused');
    const wait = (await act(id, 'read')).body.result;
    expect(wait.status).toBe('waiting');
    expect((await view(id)).state).toBe('paused');
    await person(id, 'resume');
    expect((await request(app).get(`/api/sessions/${id}/waits/${wait.wait}`).set(AGENT)).body.result.status).toBe('done');
  });

  it('ends when its person stops it or its time is up, and a waiting agent learns so', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const wait = (await act(id, 'click', { ref: 'e3' })).body.result.wait;
    await person(id, 'stop');
    expect((await request(app).get(`/api/sessions/${id}/waits/${wait}`).set(AGENT)).body.result).toMatchObject({ status: 'declined' });
    expect((await act(id, 'read')).status).toBe(409);

    const id2 = await open({ ref: 'run:2' });
    clock += 61 * 60_000;
    expect(await sessions.sweep()).toBe(1);
    expect((await view(id2)).state).toBe('closed');
  });

  it('closes what a restart left open, and says so', async () => {
    const db = openDb(':memory:');
    const opts = { db, auth: { username: 'a', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('ps-05-connectors', 'gateway-token', ['sessions'])] }, engine: fakeEngine(WEB).engine };
    const first = createApp(opts);
    const id = (await request(first).post('/api/sessions').set(AGENT).send({ ref: 'run:1', person: PERSON, rule: RULE })).body.session.id;
    const second = createApp(opts);
    const after = (await request(second).get(`/api/sessions/${id}`).set(AGENT)).body.session;
    expect(after.state).toBe('closed');
    expect(after.events.at(-1)).toMatchObject({ type: 'closed', detail: { reason: 'the browser service restarted' } });
  });

  it('refuses a rule it cannot read', async () => {
    const res = await request(app).post('/api/sessions').set(AGENT).send({ ref: 'run:1', person: PERSON, rule: { ...RULE, rule: 'anywhere' } });
    expect(res.status).toBe(422);
    expect(res.body.details[0].field).toMatch(/^rule\./);
  });
});

describe('remembering a sign-in (§ 4b)', () => {
  async function signInAndGiveBack(remember: boolean) {
    const id = await open();
    await act(id, 'open', { url: 'https://login.shop.example/' });
    await person(id, 'takeover').expect(200);
    await request(app).post(`/api/sessions/${id}/input`).set(VIEW).send({ person: PERSON, event: { type: 'key', key: 'Enter' } }).expect(204);
    const back = await person(id, 'give-back', { remember });
    return { id, back };
  }
  const take = (id: number) => request(app).post(`/api/sessions/${id}/sign-ins/take`).set(AGENT).send({});

  it('hands the caller only the signed-in website’s cookies, once, for at most 30 days', async () => {
    const { id, back } = await signInAndGiveBack(true);
    expect(back.status).toBe(200);
    const first = await take(id);
    expect(first.status).toBe(200);
    expect(first.body.sign_ins).toEqual([{ host: 'login.shop.example', state: expect.stringContaining('signed-in-cookie'), expires_at: '2027-01-07T08:00:00Z' }]);
    expect((await take(id)).body.sign_ins).toEqual([]);
    // The record says THAT it was remembered, never the cookie.
    const events = (await view(id)).events;
    expect(events.map((e: { type: string }) => e.type)).toContain('sign_in_remembered');
    expect(JSON.stringify(events)).not.toContain('signed-in-cookie');
    // Only the session's own caller collects them.
    expect((await request(app).post(`/api/sessions/${id}/sign-ins/take`).set(VIEW).send({})).status).toBe(403);
  });

  it('remembers nothing unless the person asks', async () => {
    const { id } = await signInAndGiveBack(false);
    expect((await take(id)).body.sign_ins).toEqual([]);
  });

  it('loads a remembered sign-in only for websites the rule still lets the person sign in to', async () => {
    const state = JSON.stringify({ cookies: [
      { name: 'sid', value: 'a', domain: 'login.shop.example', expires: -1 },
      { name: 'x', value: 'b', domain: '.evil.example', expires: -1 },
    ] });
    const id = await open({ storage_state: state });
    expect(JSON.parse(fake.opened.at(-1)!.storageState!).cookies.map((c: { name: string }) => c.name)).toEqual(['sid']);
    expect((await view(id)).events.find((e: { type: string }) => e.type === 'sign_ins_loaded').detail).toEqual({ hosts: ['login.shop.example'] });
    await request(app).delete(`/api/sessions/${id}`).set(AGENT).expect(200);
    await open({ ref: 'run:2', storage_state: state, rule: { ...RULE, login_sites: [] } });
    expect(fake.opened.at(-1)!.storageState).toBeUndefined();
  });

  it('loads a sign-in cookie set on a parent domain of a login website', async () => {
    const state = JSON.stringify({ cookies: [{ name: 'ESTS', value: 'x', domain: '.shop.example', expires: -1 }] });
    await open({ storage_state: state });
    expect(JSON.parse(fake.opened.at(-1)!.storageState!).cookies.map((c: { name: string }) => c.name)).toEqual(['ESTS']);
  });

  it('still gives the browser back when there is nothing to remember', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    await act(id, 'request_help', { reason: 'stuck' });
    await person(id, 'takeover').expect(200);
    expect((await person(id, 'give-back', { remember: true })).status).toBe(200);
    expect((await view(id)).events.map((e: { type: string }) => e.type)).toContain('sign_in_not_remembered');
  });
});

describe('the ceiling on browsers', () => {
  it('holds when runs ask at the same moment', async () => {
    build(1);
    const both = await Promise.all([1, 2].map((n) => request(app).post('/api/sessions').set(AGENT).send({ ref: `run:${n}`, person: PERSON, rule: RULE })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 429]);
  });
});

describe('when the browser fails after the person answered', () => {
  it('still tells the agent, instead of leaving it waiting', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const asked = (await act(id, 'click', { ref: 'e7' })).body.result;
    expect(asked).toMatchObject({ status: 'waiting', reason: 'confirm' });
    await person(id, 'confirm', { approve: true }).expect(200);
    const answer = await request(app).get(`/api/sessions/${id}/waits/${asked.wait}`).query({ timeout_ms: 100 }).set(AGENT);
    expect(answer.body.result).toMatchObject({ status: 'declined', text: expect.stringMatching(/could not go on: element e7 is gone/) });
    expect((await view(id)).state).toBe('working');
  });
});

describe('a wait whose browser closed', () => {
  it('says the browser ended, so a paused run starts again rather than resumes', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const asked = (await act(id, 'click', { ref: 'e7' })).body.result;
    expect(asked.status).toBe('waiting');
    // Nobody answered; PS-13's time ran out (or the run was stopped) meanwhile.
    await request(app).delete(`/api/sessions/${id}`).set(AGENT).expect(200);
    const answer = await request(app).get(`/api/sessions/${id}/waits/${asked.wait}`).query({ timeout_ms: 100 }).set(AGENT);
    expect(answer.body.result).toMatchObject({ status: 'declined', ended: true });
  });
});

describe('keeping the history', () => {
  it('forgets an ended session after 90 days, never an open one', async () => {
    const ended = await open();
    await act(ended, 'open', { url: 'https://shop.example/' });
    await request(app).delete(`/api/sessions/${ended}`).set(AGENT).expect(200);
    clock += 89 * 86_400_000;
    const still = await open({ ref: 'run:2' });
    expect(sessions.prune()).toBe(0);
    clock += 2 * 86_400_000;
    expect(sessions.prune()).toBe(1);
    expect((await request(app).get(`/api/sessions/${ended}/view`).query({ person: PERSON }).set(VIEW)).status).toBe(404);
    // Open past its retention would be odd, but it is the person's live browser.
    clock += 100 * 86_400_000;
    expect(sessions.prune()).toBe(0);
    expect((await view(still)).state).not.toBe(undefined);
  });
});

describe('sign-in websites people confirmed (§ 6: the admin sees each and can block it)', () => {
  it('lists them, and a block ends the confirmation and stops anyone confirming it again', async () => {
    const id = await open({ rule: { ...RULE, self_confirm_logins: true } });
    await act(id, 'open', { url: 'https://fake-login.example/' });
    await person(id, 'takeover', { confirm_site: true }).expect(200);
    const listed = (await request(app).get('/api/login-sites').set(VIEW).expect(200)).body;
    expect(listed.confirmed).toEqual([{ person: PERSON, host: 'fake-login.example', confirmed_at: expect.any(String) }]);
    // Only for the caller granted it: the agent's side cannot read or block.
    expect((await request(app).get('/api/login-sites').set(AGENT)).status).toBe(403);

    const blocked = (await request(app).post('/api/login-sites/block').set(VIEW).send({ host: 'Fake-Login.example', actor: 'boss@acme.test' }).expect(200)).body;
    expect(blocked.confirmed).toEqual([]);
    expect(blocked.blocked).toEqual([{ host: 'fake-login.example', blocked_by: 'boss@acme.test', blocked_at: expect.any(String) }]);

    await person(id, 'give-back').expect(200);
    const again = await open({ ref: 'run:2', rule: { ...RULE, self_confirm_logins: true } });
    await act(again, 'open', { url: 'https://fake-login.example/' });
    const refused = await person(again, 'takeover', { confirm_site: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/blocked for signing in/);

    await request(app).post('/api/login-sites/unblock').set(VIEW).send({ host: 'fake-login.example' }).expect(200);
    expect((await person(again, 'takeover', { confirm_site: true })).status).toBe(200);
  });
});

describe('the company’s language (DEFAULT_LANGUAGE)', () => {
  beforeEach(() => speakAtHome('de'));
  afterEach(() => speakAtHome('en'));

  it('is what the person is asked in; the agent and the stored history stay in English', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    const asked = (await act(id, 'click', { ref: 'e3' })).body.result;
    expect(asked.text).toContain('Pay or order: “Buy now”');
    const seen = await view(id);
    expect(seen.waiting.what).toMatch(/^Bezahlen oder bestellen: „Buy now“/);
    expect(seen.events.at(-1)).toMatchObject({ type: 'confirm_asked', detail: { what: seen.waiting.what } });
    await person(id, 'confirm', { approve: false });
    // A question asked under another setting reads in the language of today.
    await speakAtHome('en');
    expect((await view(id)).events.filter((e: { type: string }) => e.type === 'declined')[0].detail.what).toMatch(/^Pay or order: “Buy now”/);
  });

  it('leaves what the agent wrote itself as it wrote it', async () => {
    const id = await open();
    await act(id, 'open', { url: 'https://shop.example/' });
    await act(id, 'request_help', { reason: 'stuck', note: 'Download “x”' });
    expect((await view(id)).waiting.what).toBe('Download “x”');
  });
});
