import type { Engine, PageState, Tab, Target } from '../server/engine.js';
import type { MayConnect } from '../server/outbound.js';
import type { PersonInput } from '../shared/types.js';

/** A page of the scripted web: what it looks like and what its elements are. */
export interface FakePage {
  text?: string;
  status?: number;
  password?: boolean;
  oneTimeCode?: boolean;
  captcha?: boolean;
  /** Other websites' frames in it. */
  frames?: string[];
  /** Signing in here sets this cookie (name=value), as a real site would. */
  cookie?: string;
  elements?: Record<string, Partial<Omit<Target, 'sends'>> & { sends?: Partial<Target['sends']>; goes?: string; breaks?: boolean; file?: { name: string; content: Buffer } }>;
}

/**
 * A browser over a scripted web, for the suites: it records what was done to
 * it and, like the real one, asks `allow` before every document it loads —
 * a click that redirects included.
 */
export function fakeEngine(web: Record<string, FakePage>) {
  const log: string[] = [];
  const opened: { allow: (url: string, main?: boolean) => boolean; connect?: MayConnect; storageState?: string }[] = [];
  const engine: Engine = {
    async open({ allow, connect, storageState }) {
      opened.push({ allow, connect, storageState });
      const cookies: { name: string; value: string; domain: string; expires: number }[] = storageState ? JSON.parse(storageState).cookies : [];
      let url = 'about:blank';
      const history: string[] = [];
      const downloaded: { name: string; content: Buffer }[] = [];
      const page = () => web[url] ?? {};
      const go = (to: string) => {
        if (!allow(to)) {
          log.push(`blocked ${to}`);
          return;
        }
        history.push(url);
        url = to;
      };
      const element = (ref: string) => {
        const e = page().elements?.[ref];
        if (!e) throw new Error(`no element ${ref}`);
        return e;
      };
      const tab: Tab = {
        async navigate(to) {
          log.push(`navigate ${to}`);
          go(to);
        },
        async snapshot() {
          return page().text ?? '';
        },
        async inspect(ref) {
          const e = element(ref);
          return { secret: e.secret ?? null, submits: e.submits ?? false, download: e.download ?? false, upload: e.upload ?? false, pays: e.pays ?? false, label: e.label ?? ref, sends: { page: url, to: null, method: 'get', fields: [], check: '', ...e.sends } };
        },
        async click(ref) {
          log.push(`click ${ref}`);
          if (element(ref).breaks) throw new Error(`element ${ref} is gone`);
          const file = element(ref).file;
          if (file) downloaded.push(file);
          const to = element(ref).goes;
          if (to) go(to);
        },
        async type(ref, text, submit) {
          log.push(`type ${ref} ${text}${submit ? ' ⏎' : ''}`);
          const to = element(ref).goes;
          if (submit && to) go(to);
        },
        async select(ref, values) {
          log.push(`select ${ref} ${values.join(',')}`);
        },
        async back() {
          url = history.pop() ?? 'about:blank';
        },
        async state(): Promise<PageState> {
          const p = page();
          return { url, status: p.status ?? 200, password: !!p.password, oneTimeCode: !!p.oneTimeCode, captcha: !!p.captcha };
        },
        async shown() {
          return [await tab.state(), ...(page().frames ?? []).map((f) => ({ url: f, status: 200, password: !!web[f]?.password, oneTimeCode: !!web[f]?.oneTimeCode, captcha: false }))];
        },
        async frame() {
          return Buffer.from('jpeg');
        },
        async input(event: PersonInput) {
          log.push(`person ${event.type}`);
          // The person signs in: the scripted site moves on to its signed-in page.
          if (event.type === 'key' && event.key === 'Enter' && page().elements?.signin?.goes) {
            const set = page().cookie;
            if (set) {
              const [name, value] = set.split('=');
              cookies.push({ name: name!, value: value!, domain: new URL(url).hostname, expires: -1 });
            }
            go(page().elements!.signin!.goes!);
          }
        },
        async screenshot() {
          log.push(`screenshot ${url}`);
          return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(url)]);
        },
        async upload(ref, name, content) {
          if (!element(ref).upload) throw new Error(`element ${ref} is no file field`);
          log.push(`upload ${ref} ${name} ${content.length}`);
        },
        async downloads() {
          return downloaded.splice(0);
        },
        async storageState() {
          return JSON.stringify({ cookies });
        },
        async close() {
          log.push('closed');
        },
      };
      return tab;
    },
  };
  return { engine, log, opened };
}
