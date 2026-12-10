import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromiumAvailable, chromiumEngine } from '../server/chromium.js';
import type { Tab } from '../server/engine.js';

/**
 * The real engine against a local website: the guard holds for typed
 * addresses, links and redirects; what an element is gets read before
 * anything is done to it; a sign-in page shows as one; the person's input
 * reaches the page. Skipped where no Chromium is installed.
 */

const PAGES: Record<string, string> = {
  '/': `<h1>Shop</h1>
    <a href="/login">Anmelden</a> <a href="/away">Weg</a> <a href="/list.pdf">Preisliste</a> <a href="/big.pdf">Riesig</a>
    <form action="/found"><input name="q" aria-label="Suche"><button>Suchen</button></form>
    <button id="buy">Jetzt kaufen</button> <button type="button">Konto löschen</button> <a href="/x">Vertrag kündigen</a>`,
  '/login': `<form action="/in"><input name="user" aria-label="Benutzer"><input type="password" name="pw" aria-label="Passwort"><button>Anmelden</button></form>`,
  '/found': '<p>Ergebnisse</p>',
  '/in': '<p>Willkommen</p>',
  '/inside': `<p>Seite</p><img src="/internal/pixel.png"><script>fetch('/internal/api', { method: 'POST' }).catch(() => {});</script><img src="/public.png">`,
  '/whoami': '<p>?</p>',
  '/send': `<form action="/got" method="post" enctype="multipart/form-data"><label>Beleg <input type="file" name="beleg"></label><button>Senden</button></form>`,
};

let server: http.Server;
let base: string;
const blocked: string[] = [];
const hits: string[] = [];
const received: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    hits.push(path);
    if (path === '/in') res.setHeader('Set-Cookie', 'sid=angemeldet; Path=/; Max-Age=3600');
    if (path === '/whoami') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<p>${req.headers.cookie ?? 'niemand'}</p>`);
      return;
    }
    if (path === '/list.pdf' || path === '/big.pdf') {
      const body = path === '/big.pdf' ? Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(11 * 1024 * 1024, 0x20)]) : Buffer.from('%PDF-1.4\nPreisliste\n%%EOF\n');
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${path.slice(1)}"` }).end(body);
      return;
    }
    if (path === '/got' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('latin1'));
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Danke</p>');
      });
      return;
    }
    if (path === '/away') {
      res.writeHead(302, { Location: 'http://blocked.invalid/' }).end();
      return;
    }
    res.writeHead(PAGES[path] ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGES[path] ?? 'nope');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server?.close());

const refOf = (snapshot: string, text: string) => {
  const line = snapshot.split('\n').find((l) => l.includes(text) && l.includes('[ref='));
  const m = line && /\[ref=([^\]]+)\]/.exec(line);
  if (!m) throw new Error(`no element "${text}" in:\n${snapshot}`);
  return m[1]!;
};

describe.skipIf(!chromiumAvailable())('the Chromium engine', () => {
  it('guards every document, reads elements and pages, and takes a person’s input', { timeout: 90_000 }, async () => {
    const allow = (url: string) => {
      const ok = url === 'about:blank' || url.startsWith(base);
      if (!ok) blocked.push(url);
      return ok;
    };
    const tab: Tab = await chromiumEngine().open({ allow });
    try {
      // Typed: refused by the browser itself.
      await expect(tab.navigate('http://blocked.invalid/')).rejects.toThrow();
      expect(blocked).toContain('http://blocked.invalid/');

      await tab.navigate(`${base}/`);
      const snap = await tab.snapshot();
      expect(snap).toMatch(/Shop/);
      expect(await tab.state()).toMatchObject({ url: `${base}/`, status: 200, password: false });

      expect(await tab.inspect(refOf(snap, 'Jetzt kaufen'))).toMatchObject({ pays: true });
      expect(await tab.inspect(refOf(snap, 'Suchen'))).toMatchObject({ submits: true });
      expect(await tab.inspect(refOf(snap, 'Preisliste'))).toMatchObject({ download: true });
      expect(await tab.inspect(refOf(snap, 'Konto löschen'))).toMatchObject({ submits: true });
      expect(await tab.inspect(refOf(snap, 'Vertrag kündigen'))).toMatchObject({ submits: true });

      // A redirect off the rule: stopped at the hop, not only at the start.
      blocked.length = 0;
      await tab.click(refOf(snap, 'Weg')).catch(() => undefined);
      expect(blocked).toContain('http://blocked.invalid/');
      expect((await tab.state()).url).not.toMatch(/blocked/);

      await tab.navigate(`${base}/login`);
      const login = await tab.snapshot();
      expect(await tab.state()).toMatchObject({ password: true });
      expect((await tab.inspect(refOf(login, 'Passwort'))).secret).toBe('password');

      // The person signs in: their keys reach the page, the agent's tool is not involved.
      const frame = await tab.frame();
      expect(frame?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      await tab.type(refOf(login, 'Benutzer'), 'ada', false);
      await tab.input({ type: 'key', key: 'Tab' });
      await tab.input({ type: 'text', text: 'geheim' });
      await tab.input({ type: 'key', key: 'Enter' });
      await new Promise((r) => setTimeout(r, 1000));
      expect((await tab.state()).url).toBe(`${base}/in?user=ada&pw=geheim`);
      expect(JSON.parse(await tab.storageState())).toHaveProperty('cookies');
    } finally {
      await tab.close();
    }
  });

  it('keeps a page’s own requests off the inside of the network, and restores a remembered sign-in', { timeout: 90_000 }, async () => {
    const allow = (url: string) => url === 'about:blank' || url.startsWith(base);
    // Stand-in for "not a public address": the test server is the only one there is.
    const reachable = (url: string) => !new URL(url).pathname.startsWith('/internal/');
    const first = await chromiumEngine().open({ allow, reachable });
    let state = '';
    try {
      hits.length = 0;
      await first.navigate(`${base}/inside`);
      await new Promise((r) => setTimeout(r, 500));
      expect(hits).toContain('/public.png');
      expect(hits.filter((h) => h.startsWith('/internal/'))).toEqual([]);

      await first.navigate(`${base}/in`);
      state = await first.storageState();
      expect(state).toContain('angemeldet');
    } finally {
      await first.close();
    }
    const again = await chromiumEngine().open({ allow, storageState: state });
    try {
      await again.navigate(`${base}/whoami`);
      expect(await again.snapshot()).toMatch(/sid=angemeldet/);
    } finally {
      await again.close();
    }
  });

  it('hands back what a click downloaded, and cancels a download past the limit', { timeout: 90_000 }, async () => {
    const allow = (url: string) => url === 'about:blank' || url.startsWith(base);
    const tab = await chromiumEngine().open({ allow });
    try {
      await tab.navigate(`${base}/`);
      const snap = await tab.snapshot();
      await tab.click(refOf(snap, 'Preisliste')).catch(() => undefined);
      let got: Awaited<ReturnType<NonNullable<Tab['downloads']>>> = [];
      for (let i = 0; i < 50 && got.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        got = await tab.downloads!();
      }
      expect(got).toHaveLength(1);
      expect(got[0]!.name).toBe('list.pdf');
      expect(got[0]!.content?.subarray(0, 5).toString()).toBe('%PDF-');

      await tab.click(refOf(snap, 'Riesig')).catch(() => undefined);
      let big: typeof got = [];
      for (let i = 0; i < 100 && big.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        big = await tab.downloads!();
      }
      expect(big).toHaveLength(1);
      expect(big[0]!.content).toBeNull();
      expect(big[0]!.refused).toMatch(/larger/);
    } finally {
      await tab.close();
    }
  });

  it('puts a handed-over file into a file field, and the website receives it', { timeout: 90_000 }, async () => {
    const allow = (url: string) => url === 'about:blank' || url.startsWith(base);
    const tab = await chromiumEngine().open({ allow });
    try {
      await tab.navigate(`${base}/send`);
      const snap = await tab.snapshot();
      const field = refOf(snap, 'Beleg');
      expect(await tab.inspect(field)).toMatchObject({ upload: true });
      await tab.upload!(field, 'Rechnung 7.pdf', Buffer.from('%PDF-1.4\nRechnung sieben\n%%EOF\n'));
      await tab.click(refOf(snap, 'Senden'));
      for (let i = 0; i < 50 && received.length === 0; i += 1) await new Promise((r) => setTimeout(r, 100));
      expect(received[0]).toContain('filename="Rechnung 7.pdf"');
      expect(received[0]).toContain('Rechnung sieben');
    } finally {
      await tab.close();
    }
  });
});
