import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * Installable apps and the shells they live in — the claims the registry and
 * the shells make about them, re-derived from the files.
 *
 * - `constraints.installable` is true exactly where a module ships a manifest
 *   and the PWA copy-in (service worker template, build plugin, registration),
 *   and those are byte-identical to MOD-11's, like every other copy-in.
 * - A shell's catalogue says `installable` exactly where the registry does —
 *   it is what makes a pane open from the browser's copy when offline.
 * - Every module a shell can frame serves the shell's sign-out, and every
 *   shell frame grants the camera — or a module's scanner cannot start there.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const registry = JSON.parse(readFileSync(join(root, 'modules/registry.json'), 'utf8')) as {
  modules: { id: string; constraints: Record<string, boolean> }[];
};
const REFERENCE = 'mod-11-time-tracking';
const PWA_FILES = ['src/pwa/sw.js', 'src/pwa/register.ts', 'scripts/pwa-plugin.mjs'];
const SHELLS = ['mod-15-workspace', 'mod-16-mosaic'];

const read = (id: string, rel: string) => readFileSync(join(root, 'modules', id, rel), 'utf8');
const has = (id: string, rel: string) => existsSync(join(root, 'modules', id, rel));

describe.each(registry.modules.map((m) => [m.id, m] as const))('%s', (id, mod) => {
  it('is installable exactly when it ships the manifest and the PWA copy-in', () => {
    const files = ['public/manifest.webmanifest', ...PWA_FILES].map((rel) => has(id, rel));
    expect(files, `${id}: installable is ${mod.constraints.installable}`).toEqual(files.map(() => mod.constraints.installable));
  });

  if (!mod.constraints.installable) return;

  it('carries the PWA copy-in unchanged, and uses it', () => {
    for (const rel of PWA_FILES) expect(read(id, rel), rel).toBe(read(REFERENCE, rel));
    expect(read(id, 'vite.config.ts')).toContain('serviceWorker()');
    expect(read(id, 'src/main.tsx')).toContain('registerServiceWorker();');
    expect(read(id, 'index.html')).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
  });

  it('has a manifest an app can be installed from', () => {
    const m = JSON.parse(read(id, 'public/manifest.webmanifest'));
    expect(m).toMatchObject({ name: expect.any(String), short_name: expect.any(String), display: 'standalone', scope: '/', start_url: expect.stringMatching(/^\//) });
    expect(m.icons.some((i: { sizes: string }) => i.sizes === '512x512')).toBe(true);
    expect(m.icons.some((i: { purpose?: string }) => i.purpose === 'maskable')).toBe(true);
    for (const icon of m.icons as { src: string }[]) expect(has(id, `public${icon.src}`), icon.src).toBe(true);
  });

  it('serves the service worker and its page uncached, so an update reaches an installed app', () => {
    expect(read(id, 'server/app.ts')).toMatch(/file\.endsWith\('sw\.js'\) \|\| file\.endsWith\('index\.html'\)/);
  });
});

describe('the service worker never holds an answer', () => {
  it('leaves /api and /session to the network, and only answers its own GETs', () => {
    const sw = read(REFERENCE, 'src/pwa/sw.js');
    expect(sw).toContain("if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/session/')) return;");
    expect(sw).toContain("if (request.method !== 'GET') return;");
    expect(sw).toContain('if (url.origin !== self.location.origin) return;');
  });
});

/** The service worker as a browser runs it, with what it reaches for stood in. */
function worker(windows: { url: string; focus: () => unknown; postMessage: (m: unknown) => void }[]) {
  const listeners = new Map<string, (event: unknown) => void>();
  const opened: string[] = [];
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const self = {
    location: { origin: 'https://workspace.example' },
    navigator: {},
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => void opened.push(url) },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
  };
  runInNewContext(read(REFERENCE, 'src/pwa/sw.js').replace('__PRECACHE__', '[]'), { self, URL });
  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return { fire, opened, shown };
}

describe('a tapped notification', () => {
  const tap = async (data: unknown, windows: Parameters<typeof worker>[0] = []) => {
    const sw = worker(windows);
    await sw.fire('push', { data: { json: () => data } });
    await sw.fire('notificationclick', { notification: { close: () => undefined, data: sw.shown[0]!.options.data } });
    return sw.opened;
  };
  const event = { title: 'A ticket was assigned to you', module: 'support-tickets', href: '/agent#ticket?ref=T-104' };

  it('starts the app at the record', async () => {
    const [url] = await tap(event);
    const { origin, searchParams } = new URL(url!, 'https://workspace.example');
    expect([origin, searchParams.get('open'), searchParams.get('path')]).toEqual(['https://workspace.example', event.module, event.href]);
  });

  it('tells the app that is open already, and only this one', async () => {
    const told: [string, unknown][] = [];
    const window = (url: string) => ({ url, focus: () => undefined, postMessage: (m: unknown) => void told.push([url, JSON.parse(JSON.stringify(m))]) });
    expect(await tap(event, [window('https://elsewhere.example/'), window('https://workspace.example/#board')])).toEqual([]);
    expect(told).toEqual([['https://workspace.example/#board', { type: 'open', module: event.module, href: event.href }]]);
  });

  it('opens no other origin, whatever the notification says', async () => {
    for (const evil of ['https://evil.example/', '//evil.example', 'javascript:alert(1)', '&open=x#']) {
      for (const data of [{ ...event, href: evil }, { ...event, module: evil }, { title: 'x', module: null, href: evil }]) {
        const [url] = await tap(data);
        expect(new URL(url!, 'https://workspace.example').origin).toBe('https://workspace.example');
        expect(new URL(url!, 'https://workspace.example').pathname).toBe('/');
      }
    }
  });
});

describe.each(SHELLS)('the shell %s', (shell) => {
  const catalogue = read(shell, 'shared/catalogue.ts');
  const entries = [...catalogue.matchAll(/\{ id: '([^']+)'[^\n]*installable: (true|false) \}/g)].map((m) => [m[1]!, m[2] === 'true'] as const);

  it('says installable exactly where the registry does', () => {
    expect(entries.length).toBeGreaterThan(10);
    for (const [id, installable] of entries) {
      const mod = registry.modules.find((m) => m.id === id);
      expect(mod, id).toBeDefined();
      expect(installable, `${shell} catalogue: ${id}`).toBe(mod!.constraints.installable);
    }
  });

  it('grants its frames the camera, the clipboard and full screen', () => {
    // One component draws every frame; a second one would have to be found here.
    const screens = readdirSync(join(root, 'modules', shell, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
    const frames = screens.flatMap((f) => [...read(shell, join('src', f)).matchAll(/<iframe[\s\S]*?\n    \/>/g)].map((m) => [f, m[0]] as const));
    expect(frames.map(([f]) => f)).toEqual(['components/ModuleFrame.tsx']);
    expect(screens.filter((f) => read(shell, join('src', f)).includes('<iframe'))).toEqual(['components/ModuleFrame.tsx']);
    for (const [, frame] of frames) expect(frame).toContain('allow={FRAME_ALLOW}');
    expect(read(shell, 'src/frame.ts')).toContain("export const FRAME_ALLOW = 'camera; clipboard-read; clipboard-write; fullscreen';");
  });
});

describe('signing out from a shell', () => {
  it('is served by every module that takes a handoff', () => {
    const framable = registry.modules.filter((m) => has(m.id, 'server/app.ts') && read(m.id, 'server/app.ts').includes("app.get('/session/handoff'"));
    expect(framable.length).toBeGreaterThan(10);
    for (const m of framable) {
      // The session row is revoked too, not only the cookie cleared (auth.ts: revokeCookie).
      expect(read(m.id, 'server/app.ts'), m.id).toMatch(
        /app\.get\('\/session\/logout', \(req, res\) => \{\n      const out = signOutResponse\(req\.headers\['sec-fetch-site'\], clearedCookie\(\), \(\) => revokeCookie\(\w+, req\.headers\.cookie, 'shell sign-out'\)\);/,
      );
      expect(has(m.id, 'test/sign-out.test.ts'), m.id).toBe(true);
      expect(read(m.id, 'test/sign-out.test.ts')).toBe(read(REFERENCE, 'test/sign-out.test.ts'));
    }
  });
});
