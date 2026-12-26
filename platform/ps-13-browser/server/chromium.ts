import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PersonInput } from '../shared/types.js';
import { Cdp } from './cdp.js';
import type { Engine, PageState, Tab, Target } from './engine.js';
import { MAX_FILE_BYTES, safeName } from './files.js';
import { startOutbound, type Outbound } from './outbound.js';

/**
 * The real engine: one Chromium per session, an empty profile in a temp
 * directory, deleted when the session closes (AI-AGENTS-BROWSER § 4c).
 *
 * Two connections to it, with two jobs:
 *
 * - **Playwright MCP** (stdio, `--cdp-endpoint`) reads pages as text with
 *   element references and clicks, types, selects. It is the engine the
 *   agent's actions run through; the service calls only the handful of its
 *   tools below — never `browser_run_code_unsafe`, never its file tools.
 * - **Our own DevTools connection** ({@link Cdp}) guards every document the
 *   browser loads, in every tab and frame, redirects included — Fetch pauses
 *   each one until `allow` has said yes. It also takes the live picture and
 *   forwards the person's input, which must work while the agent's tool sits
 *   idle and must never pass through it.
 *
 * Neither sees what a shared or service worker or a WebSocket connects to;
 * the browser's own proxy does (server/outbound.ts), for every connection.
 */

export interface ChromiumOptions {
  /** CHROMIUM_PATH; unset, the Chromium Playwright installed. */
  executablePath?: string;
  /** How long one agent action may take. */
  actionTimeoutMs?: number;
  /** BROWSER_SANDBOX=container: Chromium starts without its own sandbox. */
  containerIsSandbox?: boolean;
}

const VIEWPORT = { width: 1280, height: 800 };

/** Where Playwright keeps its browsers, as its installer does. */
function defaultChromium(): string {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers', join(process.env.HOME ?? '/root', '.cache', 'ms-playwright')].filter((p): p is string => !!p);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSafe(root)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const bin of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const path = join(root, d, bin);
        if (existsSync(path)) return path;
      }
    }
  }
  throw new Error('No Chromium found — set CHROMIUM_PATH');
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Whether a Chromium is there to drive — the engine suite skips without one. */
export function chromiumAvailable(executablePath?: string): boolean {
  try {
    return existsSync(executablePath ?? defaultChromium());
  } catch {
    return false;
  }
}

// cli.js is not an export of the package; its directory is found through package.json, which is.
const MCP_CLI = join(dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')), 'cli.js');

/** Minimal MCP client over a child's stdio: initialize, then tools/call. */
class McpChild {
  private next = 1;
  private buf = '';
  private readonly pending = new Map<number, (m: { result?: McpResult; error?: { message: string } }) => void>();

  constructor(private readonly child: ChildProcess) {
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: McpResult; error?: { message: string } };
          if (msg.id !== undefined) {
            this.pending.get(msg.id)?.(msg);
            this.pending.delete(msg.id);
          }
        } catch {
          /* not ours */
        }
      }
    });
    const gone = () => {
      for (const p of this.pending.values()) p({ error: { message: 'the browser tool stopped' } });
      this.pending.clear();
    };
    child.on('exit', gone);
    // Not started at all, or written to after it ended: unheard, either event ends the service.
    child.on('error', gone);
    child.stdin!.on('error', gone);
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<McpResult> {
    const id = this.next++;
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('the browser took too long'));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result ?? {});
      });
    });
  }

  notify(method: string): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  kill(): void {
    this.child.kill('SIGKILL');
  }
}

interface McpResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  serverInfo?: unknown;
}

const textOf = (r: McpResult) => (r.content ?? []).map((c) => c.text ?? '').join('\n');

/** The JSON after `### Result`, up to the next section. */
function resultOf(text: string): unknown {
  const m = /### Result\n([\s\S]*?)(?:\n### |$)/.exec(text);
  if (!m) throw new Error('the browser returned no result');
  return JSON.parse(m[1]!);
}

/** Runs in the page, on the element: what it is before anything is done to it. */
const INSPECT = `(el) => {
  const attr = (n) => (el.getAttribute(n) || '').toLowerCase();
  const type = attr('type');
  const auto = attr('autocomplete');
  const names = attr('name') + ' ' + (el.id || '').toLowerCase();
  const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
  const secret = type === 'password' || auto.includes('password') ? 'password'
    : auto.includes('one-time-code') || /\\b(otp|totp|2fa|mfa|tan|one.?time|verification.?code|security.?code)\\b/.test(names) ? 'one_time_code' : null;
  const form = el.form || el.closest('form');
  const isButton = el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && ['submit', 'image', 'button'].includes(type)) || el.getAttribute('role') === 'button';
  const submitsForm = !!form && ((el.tagName === 'BUTTON' && (el.type || 'submit') === 'submit') || (el.tagName === 'INPUT' && ['submit', 'image'].includes(type)));
  const sendWords = /\\b(senden|absenden|abschicken|einreichen|speichern|veröffentlichen|posten|send|submit|save|post|publish|apply|confirm|bestätigen)\\b/i;
  // What deletes, cancels or agrees to something changes it as surely as a
  // form does — on a button or a link alike.
  const changeWords = /(löschen|entfernen|kündigen|stornieren|widerrufen|zurückziehen|abbestellen|akzeptieren|zustimmen|einverstanden|unterschreiben|signieren|delete|remove|cancel|revoke|withdraw|unsubscribe|accept|agree|sign\b)/i;
  const link = el.closest('a');
  // What it would send: only what a person can see. A hidden value is the
  // page's own business (a token that changes by itself), and nothing the agent typed.
  const box = form ? [...form.elements] : [...document.querySelectorAll('input, textarea, select')].filter((f) => !f.form);
  const fields = [];
  let check = 0x811c9dc5;
  for (const f of box) {
    const kind = (f.type || '').toLowerCase();
    if (!('value' in f) || ['hidden', 'submit', 'button', 'image', 'reset', 'fieldset'].includes(kind) || f.tagName === 'BUTTON' || f.tagName === 'FIELDSET' || f.tagName === 'OUTPUT') continue;
    if (f.getClientRects().length === 0) continue;
    if ((kind === 'checkbox' || kind === 'radio') && !f.checked) continue;
    const value = kind === 'file' ? [...(f.files || [])].map((x) => x.name).join(', ')
      : f.tagName === 'SELECT' ? [...f.selectedOptions].map((o) => o.text.trim()).join(', ') : String(f.value);
    if (value === '') continue;
    const name = ((f.labels && f.labels[0] && f.labels[0].innerText) || f.getAttribute('aria-label') || f.getAttribute('placeholder') || f.getAttribute('name') || kind).trim().replace(/\\s+/g, ' ').slice(0, 60);
    for (const ch of name + '=' + value + ';') check = Math.imul(check ^ ch.codePointAt(0), 0x01000193) >>> 0;
    if (fields.length < 30) fields.push({ name, value: kind === 'password' ? '•••' : value.slice(0, 300) });
  }
  const at = (raw) => { try { return new URL(raw || '', document.baseURI).href.slice(0, 500); } catch { return null; } };
  const own = submitsForm && el.hasAttribute('formaction') ? el.getAttribute('formaction') : null;
  const sends = {
    page: location.origin + location.pathname,
    to: link ? at(link.getAttribute('href')) : form ? at(own ?? form.getAttribute('action')) : null,
    method: link ? 'get' : ((submitsForm && el.getAttribute('formmethod')) || (form && form.getAttribute('method')) || 'get').toLowerCase(),
    fields: link ? [] : fields,
    check: link ? '' : check.toString(16),
  };
  const href = link ? (link.getAttribute('href') || '') : '';
  return {
    secret,
    submits: submitsForm || (isButton && sendWords.test(label)) || ((isButton || !!link) && changeWords.test(label)),
    download: !!link && (link.hasAttribute('download') || /\\.(pdf|zip|csv|xlsx?|docx?|pptx?|exe|dmg|msi|apk)(\\?|#|$)/i.test(href)),
    upload: (el.tagName === 'INPUT' && type === 'file') || !!(el.querySelector && el.querySelector('input[type=file]')) || (el.tagName === 'LABEL' && !!el.control && el.control.type === 'file'),
    pays: /(kaufen|bezahlen|zahlungspflichtig|kostenpflichtig|bestellen|buchen|\\bpay\\b|\\bbuy\\b|purchase|checkout|place order|order now|book now)/i.test(label),
    label,
    sends,
  };
}`;

/** Runs in the page: the signs of a sign-in, a second factor, a captcha. */
const PAGE_STATE = `() => {
  // Frames of the same website are part of what the page shows; another
  // website's frame is out of a script's reach and asked by itself (shown).
  const docs = [document];
  for (const d of docs) for (const f of d.querySelectorAll('iframe, frame')) {
    try { if (f.contentDocument && docs.length < 50) docs.push(f.contentDocument); } catch { /* another website's */ }
  }
  const seen = (sel) => docs.some((d) => [...d.querySelectorAll(sel)].some((e) => e.getClientRects().length > 0));
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    url: location.href,
    status: nav && nav.responseStatus ? nav.responseStatus : null,
    password: seen('input[type=password]'),
    oneTimeCode: seen('input[autocomplete~="one-time-code"]'),
    captcha: seen('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, .cf-turnstile'),
  };
}`;

/** Key names a person's keyboard sends, mapped to what DevTools dispatches. */
const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

async function waitForFile(path: string, timeoutMs: number, exited: () => boolean): Promise<string> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      if (text.includes('\n')) return text;
    }
    if (exited()) throw new Error('Chromium exited at start');
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Chromium did not start in time');
}

export function chromiumEngine(opts: ChromiumOptions = {}): Engine {
  const actionTimeout = opts.actionTimeoutMs ?? 45_000;
  return {
    async open({ allow, reachable, connect, storageState }) {
      const executable = opts.executablePath ?? defaultChromium();
      const profile = mkdtempSync(join(tmpdir(), 'ps13-'));
      const outbound: Outbound = await startOutbound(connect ?? (() => true));
      const args = [
        '--headless=new',
        // Everything through our own proxy, the loopback address included —
        // Chromium leaves that out unless told — and no name resolved, no
        // datagram sent past it.
        `--proxy-server=http://127.0.0.1:${outbound.port}`,
        '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        `--user-data-dir=${join(profile, 'profile')}`,
        '--remote-debugging-port=0',
        `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-extensions',
        '--disable-component-update',
        '--disable-dev-shm-usage',
        '--password-store=basic',
        'about:blank',
      ];
      // Chromium's sandbox needs a user who is not root and a kernel that lets
      // them open namespaces. A container gives neither or only the first; it is
      // then the only fence. Outside one, as a user, the browser keeps its own.
      if (opts.containerIsSandbox || process.getuid?.() === 0) args.unshift('--no-sandbox');
      const chrome = spawn(executable, args, { stdio: 'ignore' });
      let exited = false;
      chrome.on('exit', () => (exited = true));
      // A program that cannot be started (a wrong path, no process left) is an
      // 'error' event; without a listener it ends this whole service and every
      // other person's browser with it.
      chrome.on('error', (err) => {
        console.error('[ps-13] Chromium could not be started:', err.message);
        exited = true;
      });

      let cdp: Cdp | null = null;
      let mcp: McpChild | null = null;
      const cleanup = () => {
        mcp?.kill();
        cdp?.close();
        chrome.kill('SIGKILL');
        outbound.close();
        // Chromium's helpers can still be writing a moment after the kill
        // (a cancelled download, the profile): retry, and never let closing fail.
        try {
          rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch (err) {
          console.warn('[ps-13] could not remove a closed browser’s folder:', (err as Error).message);
        }
      };

      try {
        const [port, path] = (await waitForFile(join(profile, 'profile', 'DevToolsActivePort'), 15_000, () => exited)).split('\n');
        const endpoint = `ws://127.0.0.1:${port}${path}`;
        cdp = await Cdp.connect(endpoint);
        const c = cdp;

        // Pages in the order they appeared; the newest open one is the one on screen.
        const pages: string[] = [];
        /** Each page's own frame: its target's id. A request of any other frame is not the page's. */
        const mainFrames = new Set<string>();
        /** Frames in a process of their own (another website's), and what they hang in. */
        const frames = new Map<string, string | undefined>();
        const guard = async (sessionId: string, type: string) => {
          if (type === 'page' || type === 'iframe') {
            // Every request, not only documents: a page's own fetches must not reach the stack's network.
            await c.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
            await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
            if (type === 'page') {
              await c.send('Page.enable', {}, sessionId);
              await c.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, sessionId);
              pages.push(sessionId);
            }
          }
          // Only now may it load anything: the guard is in place first.
          await c.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
        };
        c.on('Target.attachedToTarget', (p, parent) => {
          const info = p.targetInfo as { type: string; targetId: string };
          if (info.type === 'page') mainFrames.add(info.targetId);
          if (info.type === 'iframe') frames.set(p.sessionId as string, parent);
          void guard(p.sessionId as string, info.type).catch(() => undefined);
        });
        c.on('Target.detachedFromTarget', (p) => {
          const i = pages.indexOf(p.sessionId as string);
          if (i >= 0) pages.splice(i, 1);
          frames.delete(p.sessionId as string);
        });
        c.on('Fetch.requestPaused', (p, sessionId) => {
          const url = (p.request as { url: string }).url;
          const requestId = p.requestId as string;
          const document = p.resourceType === 'Document';
          const ok = (() => {
            try {
              return document ? allow(url, mainFrames.has(p.frameId as string)) : (reachable?.(url) ?? true);
            } catch {
              return false;
            }
          })();
          void (ok ? c.send('Fetch.continueRequest', { requestId }, sessionId) : c.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)).catch(() => undefined);
        });
        await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

        if (storageState) {
          const cookies = (JSON.parse(storageState) as { cookies?: unknown[] }).cookies ?? [];
          if (cookies.length > 0) await c.send('Storage.setCookies', { cookies });
        }

        mcp = new McpChild(
          spawn(process.execPath, [MCP_CLI, '--cdp-endpoint', endpoint, '--snapshot-mode', 'none', '--image-responses', 'omit', '--output-dir', join(profile, 'out'), '--timeout-action', '15000', '--timeout-navigation', '30000'], {
            stdio: ['pipe', 'pipe', 'ignore'],
            cwd: profile,
          }),
        );
        const m = mcp;
        await m.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ps-13-browser', version: '1' } }, 20_000);
        m.notify('notifications/initialized');

        // Downloads into this session's own folder, named by Chromium's id —
        // never a name a website chose. Set after Playwright MCP attached, so
        // this is the behaviour in force. One past the size limit is cancelled
        // while it comes down, so it never fills the disk.
        const downloadDir = join(profile, 'downloads');
        mkdirSync(downloadDir, { recursive: true });
        const names = new Map<string, string>();
        const finished: { name: string; guid: string | null; refused?: string }[] = [];
        c.on('Browser.downloadWillBegin', (p) => names.set(p.guid as string, String(p.suggestedFilename ?? 'download')));
        c.on('Browser.downloadProgress', (p) => {
          const guid = p.guid as string;
          const name = names.get(guid);
          // Progress keeps coming after the cancel: a download counts once.
          if (name === undefined) return;
          if (p.state === 'inProgress' && (p.receivedBytes as number) > MAX_FILE_BYTES) {
            names.delete(guid);
            finished.push({ name, guid: null, refused: `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB` });
            void c.send('Browser.cancelDownload', { guid }).catch(() => undefined);
          } else if (p.state === 'completed' && names.delete(guid)) finished.push({ name, guid });
          else if (p.state === 'canceled') names.delete(guid);
        });
        await c.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true });

        const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
          const r = await m.request('tools/call', { name, arguments: args }, actionTimeout);
          const text = textOf(r);
          if (r.isError) {
            const err = /### Error\n([\s\S]*?)(?:\n### |$)/.exec(text)?.[1] ?? text;
            throw new Error(err.split('\n')[0]!.slice(0, 300));
          }
          return text;
        };
        const evaluate = async <T>(fn: string, target?: string): Promise<T> => resultOf(await tool('browser_evaluate', { function: fn, ...(target ? { target, element: target } : {}) })) as T;
        const page = () => {
          const id = pages.at(-1);
          if (!id) throw new Error('the browser has no page open');
          return id;
        };
        const key = async (name: string) => {
          const k = KEYS[name] ?? (name.length === 1 ? { code: '', keyCode: name.toUpperCase().charCodeAt(0), text: name } : null);
          if (!k) return;
          const base = { key: name, code: k.code, windowsVirtualKeyCode: k.keyCode };
          await c.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text } : {}) }, page());
          await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page());
        };

        const tab: Tab = {
          async navigate(url) {
            try {
              await tool('browser_navigate', { url });
            } catch (err) {
              // The error page of a refused load commits a moment after the refusal
              // and can cut the next navigation short: once more, then it is real.
              if (!/interrupted by another navigation to "chrome-error/.test((err as Error).message)) throw err;
              await new Promise((r) => setTimeout(r, 200));
              await tool('browser_navigate', { url });
            }
          },
          async snapshot() {
            return tool('browser_snapshot', {});
          },
          async inspect(ref) {
            return evaluate<Target>(INSPECT, ref);
          },
          async click(ref) {
            await tool('browser_click', { target: ref, element: ref });
          },
          async type(ref, text, submit) {
            await tool('browser_type', { target: ref, element: ref, text, submit });
          },
          async select(ref, values) {
            await tool('browser_select_option', { target: ref, element: ref, values });
          },
          async back() {
            await tool('browser_navigate_back', {});
          },
          async state() {
            return evaluate<PageState>(PAGE_STATE);
          },
          async shown() {
            const top = page();
            const within = (id: string): boolean => {
              for (let at = frames.get(id), n = 0; at !== undefined && n < 20; at = frames.get(at), n++) if (at === top) return true;
              return false;
            };
            const ask = async (id: string) => (await c.send<{ result: { value?: PageState } }>('Runtime.evaluate', { expression: `(${PAGE_STATE})()`, returnByValue: true }, id)).result.value;
            const main = await ask(top);
            if (!main) throw new Error('the page did not answer');
            // A frame that goes away while it is asked shows nothing any more.
            const inner = await Promise.all([...frames.keys()].filter(within).map((id) => ask(id).catch(() => undefined)));
            return [main, ...inner.filter((s): s is PageState => !!s)];
          },
          async frame() {
            const shot = await c.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 60 }, page());
            return Buffer.from(shot.data, 'base64');
          },
          async input(event: PersonInput) {
            const x = 'x' in event ? Math.max(0, Math.min(VIEWPORT.width, event.x)) : 0;
            const y = 'y' in event ? Math.max(0, Math.min(VIEWPORT.height, event.y)) : 0;
            if (event.type === 'click') {
              for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, page());
            } else if (event.type === 'scroll') {
              await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: event.dy }, page());
            } else if (event.type === 'key') {
              await key(event.key);
            } else {
              await c.send('Input.insertText', { text: event.text }, page());
            }
          },
          async downloads() {
            return finished.splice(0).map((d) => {
              if (!d.guid) return { name: d.name, content: null, refused: d.refused };
              const path = join(downloadDir, d.guid);
              try {
                // Read once, then gone: the session's folder holds nothing it handed on.
                if (statSync(path).size > MAX_FILE_BYTES) return { name: d.name, content: null, refused: `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB` };
                return { name: d.name, content: readFileSync(path) };
              } catch {
                return { name: d.name, content: null, refused: 'it could not be read' };
              } finally {
                rmSync(path, { force: true });
              }
            });
          },
          async screenshot() {
            const shot = await c.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, page());
            return Buffer.from(shot.data, 'base64');
          },
          async upload(ref, name, content) {
            // The bytes go into a folder of this session's own, under a fresh
            // name. Chromium reads a chosen file when the form is sent, not
            // when it is chosen, so it stays until the session closes and its
            // folder goes. Playwright MCP only reads files inside its working
            // folder — this one.
            const dir = mkdtempSync(join(profile, 'up-'));
            const path = join(dir, safeName(name));
            writeFileSync(path, content);
            await tool('browser_click', { target: ref, element: ref });
            await tool('browser_file_upload', { paths: [path] });
          },
          async storageState() {
            const { cookies } = await c.send<{ cookies: unknown[] }>('Storage.getCookies', {});
            return JSON.stringify({ cookies });
          },
          async close() {
            await c.send('Browser.close', {}, undefined, 3_000).catch(() => undefined);
            cleanup();
          },
        };
        return tab;
      } catch (err) {
        cleanup();
        throw err;
      }
    },
  };
}
