import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { REFUSALS_OF_SERVICES } from '../server/account.js';
import { openDb } from '../server/db.js';
import { createPeerClient, type FetchLike } from '../server/peers.js';
import { createModuleSessions } from '../server/sessions.js';

/**
 * One reader, one language — across the shell and the modules it shows
 * (docs/SHELL-CONTRACT.md). A module has an origin, a kept language and texts
 * of its own, so the shell tells it who is reading: in the address it opens,
 * and wherever it asks for texts.
 */
const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const PEERS = { 'mod-13-offers': { url: 'http://offers:3013', publicUrl: 'https://offers.example' } };

function build(fetch: FetchLike) {
  const peers = createPeerClient({ peers: PEERS, serviceToken: 'token', timeoutMs: 2000, fetch });
  return createApp({ db: openDb(':memory:'), auth, peers, sessions: createModuleSessions(peers) });
}

async function signIn(app: ReturnType<typeof build>): Promise<string> {
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' }).expect(200);
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

/** A module that writes its titles in the language it is asked in, and notes how it was asked. */
function module(asked: string[]): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    asked.push(`${url.pathname}${url.search}`);
    // Slow enough for a second reader to ask meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const de = url.searchParams.get('lang') === 'de';
    if (url.pathname === '/api/session/handoff') {
      asked.push(JSON.parse(String(init?.body)).path);
      return Response.json({ redeem_path: '/session/handoff?ticket=x' });
    }
    if (url.pathname === '/api/inbox') {
      const item = { id: '1', kind: 'approval', title: de ? 'Ein Angebot wartet auf Freigabe' : 'An offer waits for approval', detail: 'AN-0001', tone: 'warn', at: '2026-11-01', href: '/#offer?id=1' };
      return Response.json({ version: 1, module: 'mod-13-offers', count: 1, items: [item] });
    }
    const tile = { key: 'open', label: de ? 'Offene Angebote' : 'Offers out', value: '3', unit: null, tone: 'neutral', href: null };
    return Response.json({ summary_version: 1, module: 'mod-13-offers', generated_at: '2026-07-20T10:00:00.000Z', tiles: [tile], lists: [], context: { supported: [], applied: [] } });
  };
}

/** The screens' side, as a browser that keeps `lang`. */
async function browser(lang: string, answers: Record<string, unknown> = {}) {
  vi.resetModules();
  const asked: string[] = [];
  vi.stubGlobal('window', { location: { href: 'https://shell.example/' }, localStorage: { getItem: () => lang, setItem: () => undefined } });
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('fetch', async (path: string) => {
    asked.push(path);
    return Response.json(answers[path.split('?')[0]!] ?? {}, { status: 'error' in ((answers[path.split('?')[0]!] ?? {}) as object) ? 422 : 200 });
  });
  await (await import('../src/i18n')).startLanguage();
  return { asked, ...(await import('../src/api')), ...(await import('../src/frame')), ...(await import('../src/account-api')) };
}

afterEach(() => vi.unstubAllGlobals());

describe('opening a module', () => {
  it('names the language in front of the screen, and keeps what else is in the address', async () => {
    const { inLanguage } = await browser('de');
    expect(inLanguage('/')).toBe('/?lang=de');
    expect(inLanguage('/#invoice?id=12')).toBe('/?lang=de#invoice?id=12');
    expect(inLanguage('/shop?item=4#top')).toBe('/shop?item=4&lang=de#top');
    // English too: the module may have been read in German last.
    expect((await browser('en')).inLanguage('/')).toBe('/?lang=en');
  });

  it('goes for a frame, a ticket, and the copy without a connection', async () => {
    const { api, asked, offlineUrl } = await browser('de', { '/api/embed/mod-13-offers': { url: 'https://offers.example/x' } });
    await api.embedUrl('mod-13-offers', '/#offer?id=7');
    expect(asked).toEqual([`/api/embed/mod-13-offers?path=${encodeURIComponent('/?lang=de#offer?id=7')}`]);
    expect(offlineUrl({ embeddable: true, installable: true, publicUrl: 'https://offers.example/' }, '/#offer?id=7')).toBe('https://offers.example/?lang=de#offer?id=7');
  });

  it('reaches the module inside the signed path of the ticket', async () => {
    const asked: string[] = [];
    const app = build(module(asked));
    const cookie = await signIn(app);
    await request(app).get(`/api/embed/mod-13-offers?path=${encodeURIComponent('/?lang=de#offer?id=7')}`).set('Cookie', cookie).expect(200);
    expect(asked).toContain('/?lang=de#offer?id=7');
  });
});

describe('what the modules say', () => {
  it('comes from their inboxes in the language of who asks', async () => {
    const asked: string[] = [];
    const app = build(module(asked));
    const cookie = await signIn(app);
    const inbox = (query: string) => request(app).get(`/api/inbox${query}`).set('Cookie', cookie).expect(200);
    // At the same moment: one reader must not get the other's words.
    const [de, en, none, unknown] = await Promise.all([inbox('?lang=de'), inbox('?lang=en'), inbox(''), inbox('?lang=constructor')]);
    expect([de, en, none, unknown].map((r) => r.body.items[0].title)).toEqual(['Ein Angebot wartet auf Freigabe', 'An offer waits for approval', 'An offer waits for approval', 'An offer waits for approval']);
    expect(new Set(asked.map((a) => new URLSearchParams(a.split('?')[1]).get('lang')))).toEqual(new Set(['de', 'en']));
  });

  it('comes from their summaries the same way, and two languages share no answer on its way', async () => {
    const asked: string[] = [];
    const app = build(module(asked));
    const cookie = await signIn(app);
    const board = (query: string) => request(app).get(`/api/summaries${query}`).set('Cookie', cookie).expect(200);
    const answers = await Promise.all([board('?lang=de'), board('?lang=en'), board('?lang=de')]);
    expect(answers.map((r) => r.body.summaries[0].summary.tiles[0].label)).toEqual(['Offene Angebote', 'Offers out', 'Offene Angebote']);
    // Still one call for the two who read the same.
    expect(asked.sort()).toEqual(['/api/summary?lang=de', '/api/summary?lang=en']);
  });

  it('gives the reason in the reader’s language when a module has no figures', async () => {
    const { api, asked } = await browser('de', { '/api/summaries': { context: {}, summaries: [{ ok: false, module: 'mod-13-offers', problem: 'is not shown: you have no access to this module' }] } });
    expect((await api.summaries()).summaries[0]).toMatchObject({ problem: 'wird nicht gezeigt: Sie haben keinen Zugriff auf dieses Modul' });
    expect(asked).toEqual(['/api/summaries?lang=de']);
  });

  it('is asked for by the browser, which alone knows the language', async () => {
    const { accountApi, asked } = await browser('de', { '/api/inbox': { count: 1, items: [{ id: '1', label: 'Invoicing', title: 'Overview' }], unavailable: [] } });
    const { items } = await accountApi.inbox();
    expect(asked).toEqual(['/api/inbox?lang=de']);
    // The module's name is the shell's to translate, the title was the module's.
    expect(items[0]).toMatchObject({ label: 'Rechnungen', title: 'Overview' });
  });
});

describe('the shell itself', () => {
  it('translates the names of the modules on the screen, never what it was sent or keeps', async () => {
    const { inWords } = await browser('de');
    const sent = { modules: [{ id: 'mod-03-inventory-management', label: 'Inventory' }], actions: [{ id: 'bill-offer', label: 'BILL THIS' }] } as unknown as Parameters<typeof inWords>[0];
    expect(inWords(sent).modules[0]).toMatchObject({ id: 'mod-03-inventory-management', label: 'Lager' });
    expect(sent.modules[0]!.label).toBe('Inventory');
    expect(inWords(sent).actions[0]).toMatchObject({ id: 'bill-offer', label: 'ABRECHNEN' });
  });

  it('has a name in German for every module it can show', async () => {
    const { CATALOGUE } = await import('../shared/catalogue.js');
    const own = (await import('../shared/locales/de.js')).default.server as Record<string, string>;
    const common = (await import('../shared/locales/de.common.js')).default.server as Record<string, string>;
    expect(CATALOGUE.filter((entry) => !own[entry.label] && !common[entry.label])).toEqual([]);
  });

  it('names the first board in the reader’s language and leaves a name somebody gave', async () => {
    const { boardName } = await browser('de');
    expect([boardName({ name: 'Overview' }), boardName({ name: 'Orders' })]).toEqual(['Übersicht', 'Orders']);
  });

  it('says a refusal of PS-01 in the reader’s language', async () => {
    const { accountApi } = await browser('de', { '/api/account/password': { error: 'Validation failed', details: [{ field: 'current_password', message: 'is incorrect' }] } });
    await expect(accountApi.changePassword('a', 'b')).rejects.toMatchObject({ message: 'Bitte prüfen Sie die Eingaben', details: [{ field: 'current_password', message: 'stimmt nicht' }] });
    expect(REFUSALS_OF_SERVICES).toContain('is incorrect');
  });
});
