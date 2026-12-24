import { createHash } from 'node:crypto';
import { admit, safeName, type KeptFile } from './files.js';
import type Database from 'better-sqlite3';
import { fill, msg } from '../shared/i18n.js';
import { said, t } from './language.js';
import type { ActResult, HelpReason, PersonInput, SessionState, SessionView, SiteRule } from '../shared/types.js';
import type { Engine, PageState, Tab, Target } from './engine.js';
import { DomainError } from './errors.js';
import { effectivePreviews, isIdentityProvider, mayConnect, mayLogin, onOrigin, resourceRefusal, siteMatches, visitRefusal } from './sites.js';

/**
 * Browser sessions: one per agent run, a fresh browser each, closed after
 * the run or at the latest after BROWSER_MAX_MINUTES (AI-AGENTS-BROWSER § 4).
 *
 * The rules live here, not in a prompt (§ "Regeln"):
 *
 * - **Only where the rule allows.** Every document the browser is about to
 *   load is asked about — typed, clicked or redirected — and a run that holds
 *   company data opens only the listed websites. So does one that is signed
 *   in somewhere, except that its person may say yes to another: from then on
 *   an address can carry off what is behind the sign-in.
 * - **No secrets in the agent's hands.** It never types into a password or
 *   one-time-code field. A sign-in, second factor or captcha — whether the
 *   model says so or the page shows it — stops the agent until its person
 *   has taken over, signed in, and given it back; and a person types into a
 *   sign-in page only on the login list, whatever they took over for.
 * - **A yes before anything leaves.** Sending a form, downloading, paying:
 *   the agent's call waits until its person says yes or no — to what they
 *   were shown: a page that changed it meanwhile has not been said yes to.
 * - **Only the run's person** watches, takes over, confirms — not the admin,
 *   not a colleague (§ 4b). Another person's session is a 404.
 * - **While the person operates it the agent sees nothing**, and what the
 *   person types is passed to the browser and nowhere else.
 *
 * A session's state is derived from its events (append-only); the browser
 * itself and the calls waiting on a person live only in this process — a
 * restart ends every session, and says so.
 */

export interface SessionsOptions {
  db: Database.Database;
  engine: Engine;
  maxSessions: number;
  maxMinutes: number;
  /** BROWSER_RETENTION_DAYS: how long an ended session's history is kept (default 90, as MOD-18 keeps runs). */
  retentionDays?: number;
  /** BROWSER_PREVIEW_ORIGINS: previews inside the network an approval may name (server/sites.ts). */
  previewOrigins?: string[];
  now?: () => number;
}

/** Screenshots in one session, and the largest one: evidence, not a film. */
const MAX_SHOTS = 30;
const MAX_SHOT_BYTES = 2 * 1024 * 1024;

/**
 * A question in the history as its person reads it. Stored — and told to the
 * agent — in English: the record must not depend on the company's language.
 */
const forPeople = (detail: Record<string, unknown>) => (typeof detail.what === 'string' ? { ...detail, what: said(detail.what) } : detail);

/** The longest page text handed to the agent. */
const MAX_TEXT = 20_000;

interface Wait {
  id: number;
  reason: HelpReason | 'confirm';
  host: string | null;
  what: string | null;
  /** The call a yes carries out. */
  pending: { action: string; args: Record<string, unknown> } | null;
  /** The element as it was when the person was asked. */
  target: Target | null;
  /** What the person is shown of it. */
  shown: Target | null;
  result: ActResult | null;
  listeners: ((r: ActResult) => void)[];
}

interface Live {
  tab: Tab;
  wait: Wait | null;
  /** Sign-in websites the person took over for in this session. */
  signedIn: Set<string>;
  gate: Gate;
  /**
   * Sign-ins the person asked to remember, waiting for the caller to take
   * them (once). In memory only: cookies that sign someone in are kept,
   * encrypted, by the caller — never in this service's database.
   */
  remembered: RememberedSignIn[];
  /**
   * Files that came down after a yes and passed `admit` (server/files.ts),
   * waiting for the caller to take them (once). In memory only.
   */
  files: KeptFile[];
  /**
   * Files the caller handed over for the agent to upload (`give`), by
   * handle. In memory only, each used once; the agent names the handle, the
   * person says yes to the name and the website.
   */
  offered: Map<string, KeptFile>;
  /** Screenshots the agent took as evidence (§ 4a), handed over with the files. */
  shots: KeptFile[];
}

/** Where a browser that is signed in may go without asking, beside what the rule lists. */
interface Gate {
  /** Websites whose sign-in it holds, those its person went to themselves, and those they said yes to. */
  sites: Set<string>;
  /** The address last held back because nobody was asked — told to the agent once. */
  held: string | null;
}

/** One website's cookies, for later runs (docs/AI-AGENTS-BROWSER.md § 4b). */
export interface RememberedSignIn {
  host: string;
  /** Playwright storage state, only this website's cookies. */
  state: string;
  expires_at: string;
}

/** Remembered sign-ins last at most this long (decided: 30 days). */
export const REMEMBER_DAYS = 30;

interface Cookie {
  name: string;
  value: string;
  domain: string;
  expires?: number;
  [key: string]: unknown;
}

/** A cookie for this host or a parent domain of it — what the browser would send there. */
export const cookieFor = (cookie: Cookie, host: string): boolean => {
  const d = String(cookie.domain ?? '').replace(/^\./, '').toLowerCase();
  return d !== '' && (host === d || host.endsWith(`.${d}`));
};

function cookiesOf(state: string): Cookie[] {
  try {
    const parsed = JSON.parse(state) as { cookies?: unknown };
    return Array.isArray(parsed.cookies) ? (parsed.cookies.filter((c) => c && typeof c === 'object' && typeof (c as Cookie).name === 'string' && typeof (c as Cookie).domain === 'string') as Cookie[]) : [];
  } catch {
    return [];
  }
}

interface SessionRow {
  id: number;
  ref: string;
  caller: string;
  person: string;
  rule: string;
  company_data: number;
  created_at: string;
  closes_at: string;
}

const STATE_OF: Record<string, SessionState> = {
  opened: 'working',
  needs_person: 'needs_person',
  confirm_asked: 'confirm',
  taken_over: 'taken_over',
  given_back: 'working',
  confirmed: 'working',
  declined: 'working',
  paused: 'paused',
  resumed: 'working',
  closed: 'closed',
};

export function sessionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ref           TEXT    NOT NULL,
      caller        TEXT    NOT NULL,
      person        TEXT    NOT NULL,
      rule          TEXT    NOT NULL,
      company_data  INTEGER NOT NULL,
      created_at    TEXT    NOT NULL,
      closes_at     TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_ref ON sessions(caller, ref);
    CREATE INDEX IF NOT EXISTS idx_sessions_person ON sessions(person, id);
    CREATE TRIGGER IF NOT EXISTS sessions_unchanged BEFORE UPDATE ON sessions
      BEGIN SELECT RAISE(ABORT, 'a session never changes — its events say what happened'); END;

    -- What happened, in order: the record of who opened what, who took over,
    -- who said yes. Never the person's keystrokes, never a password.
    CREATE TABLE IF NOT EXISTS session_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      type        TEXT    NOT NULL,
      detail      TEXT,
      actor       TEXT    NOT NULL,
      at          TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_events ON session_events(session_id, id);
    CREATE TRIGGER IF NOT EXISTS session_events_no_update BEFORE UPDATE ON session_events
      BEGIN SELECT RAISE(ABORT, 'session_events is append-only'); END;

    -- Sign-in websites a person confirmed for themselves, where the approval allows that.
    CREATE TABLE IF NOT EXISTS person_login_sites (
      caller        TEXT NOT NULL,
      person        TEXT NOT NULL,
      host          TEXT NOT NULL,
      confirmed_at  TEXT NOT NULL,
      PRIMARY KEY (caller, person, host)
    );
  `);
}

/**
 * Sign-in websites the admin blocked (AI-AGENTS-BROWSER § 6: "jede
 * Bestätigung sieht der Admin und kann sperren"). A blocked host can no
 * longer be confirmed by anyone, and existing confirmations of it go.
 * Reading the site stays as the rule says; only signing in there stops.
 */
export const loginBlockSchema = `
  CREATE TABLE IF NOT EXISTS login_site_blocks (
    host        TEXT PRIMARY KEY,
    blocked_by  TEXT NOT NULL,
    blocked_at  TEXT NOT NULL
  );
`;

const NOT_LISTED = (host: string) => `${host || 'This page'} is not on the list of sign-in websites — signing in here could hand your password to a copy of the real page`;

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** A page that asks someone to sign in: a password or code field, a 401, a sign-in service. */
const asksForSignIn = (p: PageState): boolean => p.password || p.oneTimeCode || p.status === 401 || isIdentityProvider(p.url);

/** Whether a yes to `asked` is a yes to what the page has there `now`. */
const sameTarget = (asked: Target, now: Target): boolean => JSON.stringify(asked) === JSON.stringify(now);

const hostOf = (url: string | null) => {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
};

export class Sessions {
  private readonly live = new Map<number, Live>();
  /** Browsers being started: they count against the ceiling before they exist. */
  private starting = 0;
  private nextWait = 1;
  private nextFile = 1;
  private readonly db: Database.Database;
  private readonly now: () => number;

  constructor(private readonly opts: SessionsOptions) {
    this.db = opts.db;
    this.now = opts.now ?? Date.now;
    sessionSchema(this.db);
    // Whatever was open before a restart has no browser any more.
    for (const { id } of this.db.prepare('SELECT id FROM sessions').all() as { id: number }[]) {
      if (this.state(id) !== 'closed') this.event(id, 'closed', { reason: 'the browser service restarted' }, 'service');
    }
  }

  // ── Record ───────────────────────────────────────────────────────────

  private event(id: number, type: string, detail: Record<string, unknown> | null, actor: string): void {
    this.db.prepare('INSERT INTO session_events (session_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)').run(id, type, detail ? JSON.stringify(detail) : null, actor, iso(this.now()));
  }

  private state(id: number): SessionState {
    const types = this.db.prepare('SELECT type FROM session_events WHERE session_id = ? ORDER BY id DESC').all(id) as { type: string }[];
    for (const { type } of types) if (STATE_OF[type]) return STATE_OF[type]!;
    return 'working';
  }

  private row(id: number): SessionRow {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    if (!row) throw new DomainError(404, 'Session not found');
    return row;
  }

  /** The caller's own session (the agent side). */
  private ownRow(id: number, caller: string): SessionRow {
    const row = this.row(id);
    if (row.caller !== caller) throw new DomainError(404, 'Session not found');
    return row;
  }

  /** The run's person's session (the live view): anyone else's is not there. */
  private personRow(id: number, person: string): SessionRow {
    const row = this.row(id);
    if (row.person !== person.toLowerCase()) throw new DomainError(404, 'Session not found');
    return row;
  }

  private ruleOf(row: SessionRow): SiteRule {
    return JSON.parse(row.rule) as SiteRule;
  }

  /**
   * Whether this browser is signed in somewhere: a remembered sign-in was
   * loaded, or its person was at a sign-in page. Read from the history, so it
   * never goes back to no.
   */
  private signedIn(id: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM session_events WHERE session_id = ? AND type IN ('sign_ins_loaded', 'signed_in') LIMIT 1").get(id);
  }

  /** May the person sign in at `host`? What the administration blocked counts before any list. */
  private maySignIn(row: SessionRow, host: string): boolean {
    return !this.blocked(host) && mayLogin(host, this.ruleOf(row), this.confirmedSite(row, host));
  }

  /** The person signs in at `host`: recorded once, and the browser is one that holds a sign-in from now on. */
  private signingIn(row: SessionRow, live: Live, host: string): void {
    if (live.signedIn.has(host)) return;
    live.signedIn.add(host);
    live.gate.sites.add(host);
    this.event(row.id, 'signed_in', { host }, row.person);
  }

  private tab(id: number): Live {
    const live = this.live.get(id);
    if (!live || this.state(id) === 'closed') throw new DomainError(409, 'The browser session has ended');
    return live;
  }

  async view(id: number, person: string): Promise<SessionView> {
    return this.viewOf(this.personRow(id, person));
  }

  /** The agent side sees the same — it is how it learns the person gave the browser back. */
  async viewForCaller(id: number, caller: string): Promise<SessionView> {
    return this.viewOf(this.ownRow(id, caller));
  }

  private async viewOf(row: SessionRow): Promise<SessionView> {
    const state = this.state(row.id);
    const live = this.live.get(row.id);
    const url = live && state !== 'closed' ? (await live.tab.state().catch(() => null))?.url ?? null : null;
    const wait = live?.wait;
    const shown = live && state === 'taken_over' ? await live.tab.shown().catch(() => []) : [];
    const signInHosts = [...new Set(shown.filter(asksForSignIn).map((p) => hostOf(p.url) ?? ''))].filter(Boolean);
    const events = (this.db.prepare('SELECT type, detail, actor, at FROM session_events WHERE session_id = ? ORDER BY id').all(row.id) as { type: string; detail: string | null; actor: string; at: string }[]).map(
      (e) => ({ ...e, detail: e.detail ? forPeople(JSON.parse(e.detail) as Record<string, unknown>) : null }),
    );
    return {
      id: row.id,
      ref: row.ref,
      person: row.person,
      state,
      url,
      host: hostOf(url),
      waiting: wait
        ? {
            reason: wait.reason,
            host: wait.host,
            what: wait.reason === 'confirm' && wait.what ? said(wait.what) : wait.what,
            login_allowed: wait.reason === 'confirm' || wait.host === null ? null : this.maySignIn(row, wait.host),
            sending: wait.shown ? { to: wait.shown.sends.to, method: wait.shown.sends.method, fields: wait.shown.sends.fields } : null,
          }
        : null,
      signed_in: this.signedIn(row.id),
      sign_in_pages: signInHosts.map((host) => ({ host, allowed: this.maySignIn(row, host) })),
      created_at: row.created_at,
      closes_at: row.closes_at,
      events,
    };
  }

  list(person: string): { id: number; ref: string; state: SessionState; created_at: string }[] {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE person = ? ORDER BY id DESC LIMIT 50').all(person.toLowerCase()) as SessionRow[];
    return rows.map((r) => ({ id: r.id, ref: r.ref, state: this.state(r.id), created_at: r.created_at }));
  }

  // ── The agent's side ─────────────────────────────────────────────────

  /** A session for one run: the same one again while it is open. */
  async open(input: { caller: string; ref: string; person: string; rule: SiteRule; companyData: boolean; storageState?: string }): Promise<SessionView> {
    const person = input.person.toLowerCase();
    const existing = this.db.prepare('SELECT * FROM sessions WHERE caller = ? AND ref = ? ORDER BY id DESC LIMIT 1').get(input.caller, input.ref) as SessionRow | undefined;
    if (existing && this.state(existing.id) !== 'closed' && this.live.has(existing.id)) {
      if (existing.person !== person) throw new DomainError(409, 'This run already has a browser for someone else');
      return this.viewOf(existing);
    }
    // A fixed number of browsers: the rest of the stack must never feel them (§ 4c).
    if (this.live.size + this.starting >= this.opts.maxSessions) throw new DomainError(429, `All ${this.opts.maxSessions} browsers are busy — try again shortly`);
    const created = this.now();
    const id = Number(
      this.db
        .prepare('INSERT INTO sessions (ref, caller, person, rule, company_data, created_at, closes_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(input.ref, input.caller, person, JSON.stringify(input.rule), input.companyData ? 1 : 0, iso(created), iso(created + this.opts.maxMinutes * 60_000)).lastInsertRowid,
    );
    const previews = effectivePreviews(input.rule, this.opts.previewOrigins ?? []);
    const gate: Gate = { sites: new Set(), held: null };
    const allow = (url: string, main = true) => {
      let refusal = visitRefusal(url, input.rule, input.companyData, previews);
      // Only the page itself: what a frame loads is the website's choice, not the agent's.
      if (!refusal && main && !input.companyData) {
        const host = hostOf(url);
        if (host && this.state(id) === 'taken_over') gate.sites.add(host);
        else if (this.mustAsk(id, url, input.rule, gate, previews)) {
          refusal = `${host} was not opened: this browser is signed in, and its person was not asked`;
          gate.held = url;
        }
      }
      if (refusal) this.event(id, 'refused', { url: url.slice(0, 300), reason: refusal }, 'rule');
      return refusal === null;
    };
    const told = new Set<string>();
    const connect = (host: string, port: number, address: string) => {
      const ok = mayConnect(host, port, address, previews);
      // Once per address: a page that keeps trying must not fill the history.
      if (!ok && !told.has(`${host}:${port}`) && told.size < 50) {
        told.add(`${host}:${port}`);
        this.event(id, 'refused', { url: `${host}:${port}`.slice(0, 300), reason: 'the address is inside the network' }, 'rule');
      }
      return ok;
    };
    // Remembered sign-ins come back only for websites this person may sign
    // in to under THIS rule: an admin who took a site off the login list
    // ended its remembered sign-ins with it.
    // A cookie counts for a login website when the browser would send it
    // there — its own host or a parent domain (`.microsoftonline.com`), as
    // `remember` collected it.
    const confirmed = input.rule.self_confirm_logins
      ? (this.db.prepare('SELECT host FROM person_login_sites WHERE caller = ? AND person = ?').all(input.caller, person) as { host: string }[]).map((r) => r.host)
      : [];
    const loginHosts = [...input.rule.login_sites, ...confirmed].filter((h) => !this.blocked(h));
    let storageState: string | undefined;
    const loaded = new Set<string>();
    if (input.storageState) {
      const cookies = cookiesOf(input.storageState).filter((c) => {
        const hosts = loginHosts.filter((h) => cookieFor(c, h));
        for (const h of hosts) loaded.add(h);
        // The whole website the cookie is for: signed in at login.x.at, the portal is x.at.
        if (hosts.length > 0) gate.sites.add(c.domain.replace(/^\./, '').toLowerCase());
        return hosts.length > 0;
      });
      if (cookies.length > 0) storageState = JSON.stringify({ cookies });
    }
    if (loaded.size > 0) this.event(id, 'sign_ins_loaded', { hosts: [...loaded].sort() }, input.caller);
    this.starting++;
    try {
      this.live.set(id, { tab: await this.opts.engine.open({ allow, reachable: (url) => resourceRefusal(url, previews) === null, connect, storageState }), wait: null, signedIn: new Set(), gate, remembered: [], files: [], offered: new Map(), shots: [] });
    } catch (err) {
      this.event(id, 'closed', { reason: `the browser did not start: ${(err as Error).message}` }, 'service');
      throw new DomainError(503, 'The browser did not start');
    } finally {
      this.starting--;
    }
    this.event(id, 'opened', { ref: input.ref, company_data: input.companyData }, input.caller);
    return this.viewOf(this.row(id));
  }

  /**
   * Whether a browser that is signed in has to ask before it goes to `url`:
   * an address is a message to whoever owns the website, and a page could
   * talk the agent into writing what it read behind the sign-in into one. The
   * run itself need not hold company data for that — the sign-in does.
   */
  private mustAsk(id: number, url: string, rule: SiteRule, gate: Gate, previews: readonly string[]): boolean {
    const host = hostOf(url);
    if (!host || !this.signedIn(id) || onOrigin(url, previews)) return false;
    return !siteMatches(host, [...rule.allowed_sites, ...rule.login_sites, ...gate.sites]);
  }

  /** One action of the agent. Waits on its person rather than doing what needs one. */
  async act(id: number, caller: string, action: string, args: Record<string, unknown>): Promise<ActResult> {
    try {
      return await this.actOn(id, caller, action, args);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      // A stale reference, a page that went away: the model reads why and tries again.
      const held = this.live.get(id) ? this.heldBack(this.live.get(id)!) : '';
      throw new DomainError(422, `The browser could not do that: ${(err as Error).message.slice(0, 300)}${held ? ` — ${held}` : ''}`);
    }
  }

  private async actOn(id: number, caller: string, action: string, args: Record<string, unknown>): Promise<ActResult> {
    const row = this.ownRow(id, caller);
    const live = this.tab(id);
    if (live.wait) return this.waiting(live.wait);
    const state = this.state(id);
    // Paused or in the person's hands: the agent waits until it is given back.
    // No event — the state stays what the person made it.
    if (state !== 'working') return this.waitFor(row, live, 'stuck', null, state === 'paused' ? 'The person has paused the browser' : 'The person is operating the browser', null, false);

    const ref = () => {
      const r = args.ref;
      if (typeof r !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(r)) throw new DomainError(422, 'Validation failed', [{ field: 'ref', message: 'is an element reference from the page text, like e12' }]);
      return r;
    };
    switch (action) {
      case 'open': {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        const rule = this.ruleOf(row);
        const refusal = visitRefusal(url, rule, row.company_data === 1, effectivePreviews(rule, this.opts.previewOrigins ?? []));
        if (refusal) {
          this.event(id, 'refused', { url: url.slice(0, 300), reason: refusal }, 'rule');
          throw new DomainError(403, `Not opened: ${refusal}`);
        }
        if (row.company_data !== 1 && this.mustAsk(id, url, rule, live.gate, effectivePreviews(rule, this.opts.previewOrigins ?? []))) {
          return this.ask(row, live, fill(msg('Open {url} — this browser is signed in, and an address can carry away what was read there'), { url: url.slice(0, 500) }), { action, args: { url } }, null);
        }
        this.event(id, 'visited', { url: url.slice(0, 300) }, caller);
        await live.tab.navigate(url);
        return this.after(row, live, 'Opened.');
      }
      case 'read':
        return this.after(row, live, '');
      case 'back':
        await live.tab.back();
        return this.after(row, live, 'Went back.');
      case 'click': {
        const r = ref();
        const target = await live.tab.inspect(r);
        if (target.upload) throw new DomainError(403, 'That opens a file picker: use upload with a file you were given');
        const ask = this.needsYes(target);
        if (ask) return this.ask(row, live, ask, { action, args: { ref: r } }, target);
        await live.tab.click(r);
        this.event(id, 'action', { action, label: target.label.slice(0, 120) }, caller);
        return this.after(row, live, `Clicked ${target.label || r}.`);
      }
      case 'type': {
        const r = ref();
        const text = typeof args.text === 'string' ? args.text.slice(0, 2_000) : '';
        const submit = args.submit === true;
        const target = await live.tab.inspect(r);
        // Never, whatever it read somewhere: a manipulated agent cannot sign in as anyone.
        if (target.secret) {
          this.event(id, 'refused', { reason: `typing into a ${target.secret} field` }, 'rule');
          throw new DomainError(403, 'The agent never types into password or code fields — ask the person to sign in (request_help)');
        }
        if (submit) {
          const { sends, ...is } = target;
          // The text is not in the field yet: shown as what it will be, compared as what it is.
          const wait = await this.ask(row, live, this.sendTheForm(target, target.label || r), { action, args: { ref: r, text, submit } }, target);
          live.wait!.shown = { ...is, sends: { ...sends, fields: [...sends.fields, { name: target.label || r, value: text }] } };
          return wait;
        }
        await live.tab.type(r, text, false);
        this.event(id, 'action', { action, label: target.label.slice(0, 120) }, caller);
        return this.after(row, live, `Typed into ${target.label || r}.`);
      }
      case 'select': {
        const r = ref();
        const values = Array.isArray(args.values) ? args.values.filter((v): v is string => typeof v === 'string').slice(0, 20) : [];
        await live.tab.select(r, values);
        this.event(id, 'action', { action }, caller);
        return this.after(row, live, 'Selected.');
      }
      case 'upload': {
        // Always a yes: a file from the company leaves for a website.
        const r = ref();
        const handle = typeof args.file === 'string' ? args.file : '';
        const file = live.offered.get(handle);
        if (!file) throw new DomainError(422, 'Validation failed', [{ field: 'file', message: 'is a file you were given for this run' }]);
        const target = await live.tab.inspect(r);
        if (!target.upload) throw new DomainError(422, `${target.label || r} is not a file field`);
        const page = await live.tab.state();
        return this.ask(row, live, fill(msg('Upload “{name}” ({kb} KB) to {host}'), { name: file.name, kb: Math.ceil(file.size / 1024), host: hostOf(page.url) ?? '?' }), { action, args: { ref: r, file: handle } }, target);
      }
      case 'screenshot': {
        // Evidence for a check (§ 4a): what the page shows now, for the report —
        // never while the person operates it (that waited above).
        if (!live.tab.screenshot) throw new DomainError(422, 'This browser takes no screenshots');
        if (live.shots.length >= MAX_SHOTS) throw new DomainError(422, `At most ${MAX_SHOTS} screenshots in one run`);
        const caption = typeof args.caption === 'string' ? safeName(args.caption.replace(/[\\/]/g, '_')).replace(/\.[a-z0-9]{1,8}$/i, '').slice(0, 60) : '';
        const base = caption && caption !== 'download' ? caption : t('Screenshot {n}', { n: live.shots.length + 1 });
        let name = `${base}.jpg`;
        for (let n = 2; live.shots.some((s) => s.name === name); n++) name = `${base} (${n}).jpg`;
        const bytes = await live.tab.screenshot();
        if (bytes.length > MAX_SHOT_BYTES || !(bytes[0] === 0xff && bytes[1] === 0xd8)) throw new DomainError(422, 'The screenshot could not be taken');
        const shot: KeptFile = { name, type: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes };
        live.shots.push(shot);
        const page = await live.tab.state();
        this.event(id, 'screenshot', { name, url: page.url.slice(0, 300), sha256: shot.sha256 }, caller);
        return { status: 'done', text: `Screenshot “${name}” of ${page.url.slice(0, 300)}: it is attached to the report.` };
      }
      case 'request_help': {
        const reason = (['login', 'second_factor', 'captcha', 'stuck'] as const).find((x) => x === args.reason) ?? 'stuck';
        const page = await live.tab.state();
        return this.waitFor(row, live, reason, hostOf(page.url), typeof args.note === 'string' ? args.note.slice(0, 300) : null, null);
      }
      default:
        throw new DomainError(422, `Unknown action ${action}`);
    }
  }

  /** Sending, downloading, paying: what the person is asked, or null. */
  private needsYes(target: Target): string | null {
    // The website it goes to, where the page names one.
    const v = { label: target.label, host: hostOf(target.sends.to) ?? '' };
    if (target.pays) return fill(v.host ? msg('Pay or order: “{label}” to {host}') : msg('Pay or order: “{label}”'), v);
    if (target.submits) return this.sendTheForm(target, target.label);
    if (target.download) return fill(v.host ? msg('Download “{label}” to {host}') : msg('Download “{label}”'), v);
    return null;
  }

  private sendTheForm(target: Target, label: string): string {
    const host = hostOf(target.sends.to);
    return host ? fill(msg('Send the form with “{label}” to {host}'), { label, host }) : fill(msg('Send the form with “{label}”'), { label });
  }

  /** What the agent is told about an address the browser held back, once. */
  private heldBack(live: Live): string {
    const url = live.gate.held;
    live.gate.held = null;
    return url ? `${url.slice(0, 300)} was not opened: this browser is signed in, so its person has to say yes first — use open with that address to ask them` : '';
  }

  /** After an action: a sign-in page stops the agent; otherwise the page as text. */
  /**
   * What came down since the last look. Only a download the person said yes
   * to (or started themselves while operating the browser) may leave, and
   * only as a file `admit` accepts; anything else is discarded and recorded —
   * name and reason, never the content. The agent learns the name and size.
   */
  private async collect(row: SessionRow, live: Live, confirmed: boolean): Promise<string> {
    const got = (await live.tab.downloads?.().catch(() => [])) ?? [];
    const said: string[] = [];
    for (const d of got) {
      const verdict = !confirmed
        ? { refused: 'started without the person’s yes', name: safeName(d.name) }
        : d.content === null
          ? { refused: d.refused ?? 'it did not come down', name: safeName(d.name) }
          : admit(d.name, d.content, live.files);
      if ('file' in verdict) {
        live.files.push(verdict.file);
        this.event(row.id, 'downloaded', { name: verdict.file.name, type: verdict.file.type, size: verdict.file.size, sha256: verdict.file.sha256 }, 'service');
        said.push(`Downloaded “${verdict.file.name}” (${verdict.file.type}, ${Math.ceil(verdict.file.size / 1024)} KB): it is attached to the report; its content is not shown to you.`);
      } else {
        this.event(row.id, 'download_discarded', { name: verdict.name, reason: verdict.refused }, 'service');
        said.push(`A download “${verdict.name}” was discarded: ${verdict.refused}.`);
      }
    }
    return said.join('\n');
  }

  private async after(row: SessionRow, live: Live, said: string, confirmed = false): Promise<ActResult> {
    const files = await this.collect(row, live, confirmed);
    if (files) said = said ? `${said}\n${files}` : files;
    const held = this.heldBack(live);
    if (held) said = said ? `${said}\n${held}` : held;
    const page = await live.tab.state();
    const host = hostOf(page.url);
    const reason: HelpReason | null = page.oneTimeCode ? 'second_factor' : page.captcha ? 'captcha' : asksForSignIn(page) ? 'login' : null;
    // Seen by the service, not by the model: a page cannot talk the agent past it.
    if (reason) return this.waitFor(row, live, reason, host, null, null);
    const text = await live.tab.snapshot();
    return { status: 'done', text: `${said}${said ? '\n' : ''}Page: ${page.url}\n\n${text.slice(0, MAX_TEXT)}` };
  }

  private ask(row: SessionRow, live: Live, what: string, pending: { action: string; args: Record<string, unknown> }, target: Target | null): Promise<ActResult> {
    return this.waitFor(row, live, 'confirm', null, what, pending, true, target);
  }

  private async waitFor(row: SessionRow, live: Live, reason: HelpReason | 'confirm', host: string | null, what: string | null, pending: Wait['pending'], record = true, target: Target | null = null): Promise<ActResult> {
    const wait: Wait = { id: this.nextWait++, reason, host, what, pending, target, shown: target, result: null, listeners: [] };
    live.wait = wait;
    if (!record) return this.waiting(wait);
    if (reason === 'confirm') this.event(row.id, 'confirm_asked', { what }, 'service');
    else this.event(row.id, 'needs_person', { reason, host, note: what }, 'service');
    return this.waiting(wait);
  }

  private waiting(wait: Wait): ActResult {
    const text =
      wait.reason === 'confirm'
        ? `Waiting for the person to confirm: ${wait.what}`
        : wait.reason === 'stuck'
          ? 'Waiting for the person to look at the browser'
          : `Waiting for the person to sign in${wait.host ? ` at ${wait.host}` : ''} (${wait.reason.replace('_', ' ')})`;
    return { status: 'waiting', wait: wait.id, reason: wait.reason, text };
  }

  /** The outcome of a wait, once there is one — long-polled by the agent's side, at most `timeoutMs`. */
  async outcome(id: number, caller: string, waitId: number, timeoutMs: number): Promise<ActResult> {
    this.ownRow(id, caller);
    const live = this.live.get(id);
    const wait = live?.wait?.id === waitId ? live.wait : (this.done.get(id)?.id === waitId ? this.done.get(id) : undefined);
    if (!wait) {
      // Marked, so a paused run knows to start again rather than resume (MOD-18).
      if (this.state(id) === 'closed') return { status: 'declined', text: 'The browser session has ended', ended: true };
      throw new DomainError(404, 'No such wait');
    }
    if (wait.result) return wait.result;
    return new Promise<ActResult>((resolve) => {
      const timer = setTimeout(() => resolve(this.waiting(wait)), timeoutMs);
      wait.listeners.push((r) => {
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  /** The last answered wait of each session, so a poll arriving after the answer still gets it. */
  private readonly done = new Map<number, Wait>();

  /**
   * Answer a wait. The answer may itself be a new wait — given back on a page
   * that still asks for a sign-in — and the agent then learns which one.
   */
  private resolve(id: number, wait: Wait, result: ActResult): void {
    wait.result = result;
    this.done.set(id, wait);
    for (const l of wait.listeners.splice(0)) l(result);
  }

  /**
   * Answer a wait with what `work` yields — or, when the browser fails on
   * the way (a stale element, a page that went away), with why. The wait is
   * already taken: left unanswered, the agent would wait for nothing.
   */
  private async settle(id: number, wait: Wait, work: () => Promise<ActResult>): Promise<void> {
    let result: ActResult;
    try {
      result = await work();
    } catch (err) {
      result = { status: 'declined', text: `The browser could not go on: ${(err as Error).message.slice(0, 300)}` };
      this.event(id, 'failed', { reason: result.text }, 'service');
    }
    this.resolve(id, wait, result);
  }

  /** Take the open wait off before anything runs: a second click cannot answer it twice. */
  private take(live: Live): Wait | null {
    const wait = live.wait;
    live.wait = null;
    return wait;
  }

  // ── The person's side ────────────────────────────────────────────────

  private confirmedSite(row: SessionRow, host: string): boolean {
    if (this.blocked(host)) return false;
    return !!this.db.prepare('SELECT 1 FROM person_login_sites WHERE caller = ? AND person = ? AND host = ?').get(row.caller, row.person, host);
  }

  private blocked(host: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM login_site_blocks WHERE host = ?').get(host.toLowerCase());
  }

  // ── The admin's side: what people confirmed, and blocking it ─────────

  loginSites(): { confirmed: { person: string; host: string; confirmed_at: string }[]; blocked: { host: string; blocked_by: string; blocked_at: string }[] } {
    return {
      confirmed: this.db.prepare('SELECT person, host, MIN(confirmed_at) AS confirmed_at FROM person_login_sites GROUP BY person, host ORDER BY confirmed_at DESC').all() as { person: string; host: string; confirmed_at: string }[],
      blocked: this.db.prepare('SELECT host, blocked_by, blocked_at FROM login_site_blocks ORDER BY host').all() as { host: string; blocked_by: string; blocked_at: string }[],
    };
  }

  blockLoginSite(host: string, actor: string): void {
    const h = host.trim().toLowerCase();
    if (!/^[a-z0-9.-]{1,253}$/.test(h) || !h.includes('.')) throw new DomainError(422, 'Validation failed', [{ field: 'host', message: 'is a website, e.g. portal.example.at' }]);
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO login_site_blocks (host, blocked_by, blocked_at) VALUES (?, ?, ?)').run(h, actor.toLowerCase(), iso(this.now()));
      this.db.prepare('DELETE FROM person_login_sites WHERE host = ?').run(h);
    })();
  }

  unblockLoginSite(host: string): boolean {
    return this.db.prepare('DELETE FROM login_site_blocks WHERE host = ?').run(host.trim().toLowerCase()).changes > 0;
  }

  /**
   * The person operates the browser. To sign in only on the login list —
   * or, where the approval allows it, on a website they confirm for
   * themselves, with the real address in front of them (`confirm_site`).
   */
  async takeOver(id: number, person: string, confirmSite: boolean): Promise<SessionView> {
    const row = this.personRow(id, person);
    const live = this.tab(id);
    if (live.wait?.reason === 'confirm') throw new DomainError(409, 'Answer the question first: ' + live.wait.what);
    const waitsForSignIn = !!live.wait && live.wait.reason !== 'stuck';
    // The page as it is now, not as it was when the agent stopped: it can
    // have moved on. Whatever they take over for, a sign-in website on screen
    // is confirmed here — or typing into it is refused (`input`).
    const hosts = new Set<string>();
    if (waitsForSignIn) hosts.add(hostOf((await live.tab.state()).url) ?? live.wait!.host ?? '');
    if (waitsForSignIn || confirmSite) for (const p of (await live.tab.shown()).filter(asksForSignIn)) hosts.add(hostOf(p.url) ?? '');
    hosts.delete('');
    for (const host of hosts) {
      if (!this.maySignIn(row, host)) {
        if (this.blocked(host)) throw new DomainError(409, `${host} is blocked for signing in by the administration`);
        if (!(this.ruleOf(row).self_confirm_logins && confirmSite)) throw new DomainError(409, NOT_LISTED(host));
        this.db.prepare('INSERT OR IGNORE INTO person_login_sites (caller, person, host, confirmed_at) VALUES (?, ?, ?, ?)').run(row.caller, row.person, host, iso(this.now()));
        this.event(id, 'login_site_confirmed', { host }, row.person);
      }
      this.signingIn(row, live, host);
    }
    if (this.state(id) === 'taken_over') return this.viewOf(row);
    this.event(id, 'taken_over', null, row.person);
    return this.viewOf(row);
  }

  /**
   * Forwarded to the browser while the person operates it; recorded nowhere.
   * Typing is asked about first, every time: whatever they took over for, the
   * page may by now be one that asks for a password — and may be a copy.
   */
  async input(id: number, person: string, event: PersonInput): Promise<void> {
    const row = this.personRow(id, person);
    const live = this.tab(id);
    if (this.state(id) !== 'taken_over') throw new DomainError(409, 'Take over the browser first');
    if (event.type === 'text' || event.type === 'key') {
      for (const p of (await live.tab.shown()).filter(asksForSignIn)) {
        const host = hostOf(p.url) ?? '';
        if (this.blocked(host)) throw new DomainError(409, `${host} is blocked for signing in by the administration`);
        if (!this.maySignIn(row, host)) throw new DomainError(409, NOT_LISTED(host));
        this.signingIn(row, live, host);
      }
    }
    await live.tab.input(event);
  }

  /** The person hands the browser back: the agent goes on from the page as it is now. */
  async giveBack(id: number, person: string, remember = false): Promise<SessionView> {
    const row = this.personRow(id, person);
    const live = this.tab(id);
    if (this.state(id) !== 'taken_over') throw new DomainError(409, 'The browser is not taken over');
    // Remembering is a convenience: when there is nothing to keep, the
    // browser still goes back — the history says what was (not) remembered.
    if (remember) await this.remember(row, live);
    // What the person downloaded themselves is theirs to keep: their own click is the yes.
    const downloaded = await this.collect(row, live, true);
    this.event(id, 'given_back', null, row.person);
    const wait = this.take(live);
    if (wait) await this.settle(id, wait, () => this.after(row, live, ['The person operated the browser and gave it back.', downloaded].filter(Boolean).join('\n')));
    return this.viewOf(row);
  }

  /**
   * "Remember this sign-in for later runs": the cookies of the websites the
   * person signed in to during this session — and the page they hand back,
   * if they may sign in there — never a password. Only what the browser
   * would send to those hosts, so one sign-in cannot carry another site's.
   */
  private async remember(row: SessionRow, live: Live): Promise<void> {
    const here = hostOf((await live.tab.state()).url);
    // Asked again: the administration may have blocked one of them since.
    const hosts = new Set([...live.signedIn].filter((h) => this.maySignIn(row, h)));
    if (here && this.maySignIn(row, here)) hosts.add(here);
    if (hosts.size === 0) {
      this.event(row.id, 'sign_in_not_remembered', { reason: 'no website of the login list' }, row.person);
      return;
    }
    const cookies = cookiesOf(await live.tab.storageState());
    const limit = this.now() + REMEMBER_DAYS * 86_400_000;
    const kept: string[] = [];
    for (const host of [...hosts].sort()) {
      const own = cookies.filter((c) => cookieFor(c, host));
      if (own.length === 0) continue;
      // Sooner when the website itself lets the sign-in lapse sooner.
      const lasting = own.filter((c) => typeof c.expires === 'number' && c.expires > 0).map((c) => c.expires! * 1000);
      const ends = lasting.length === own.length ? Math.min(limit, Math.max(...lasting)) : limit;
      live.remembered = live.remembered.filter((r) => r.host !== host);
      live.remembered.push({ host, state: JSON.stringify({ cookies: own }), expires_at: iso(ends) });
      kept.push(host);
    }
    if (kept.length === 0) {
      this.event(row.id, 'sign_in_not_remembered', { reason: 'the website set no sign-in cookies' }, row.person);
      return;
    }
    this.event(row.id, 'sign_in_remembered', { hosts: kept }, row.person);
  }

  /** The caller collects the sign-ins its person asked to remember — once. */
  /**
   * A file the caller hands over for the agent to upload: checked as a
   * download is (kind, size — nothing that runs), recorded by name and hash,
   * and held until the person says yes to it or the session ends.
   */
  giveFile(id: number, caller: string, input: { name: string; content: Buffer }): { file: string; name: string; type: string; size: number } {
    const row = this.row(id);
    if (row.caller !== caller) throw new DomainError(404, 'Session not found');
    const live = this.tab(id);
    const verdict = admit(input.name, input.content, [...live.offered.values()]);
    if ('refused' in verdict) throw new DomainError(422, `Not offered: “${verdict.name}” is ${verdict.refused}`);
    const handle = `f${this.nextFile++}`;
    live.offered.set(handle, verdict.file);
    this.event(id, 'upload_offered', { file: handle, name: verdict.file.name, type: verdict.file.type, size: verdict.file.size, sha256: verdict.file.sha256 }, caller);
    return { file: handle, name: verdict.file.name, type: verdict.file.type, size: verdict.file.size };
  }

  /** The files that came down, handed to the caller once — for the run's report. */
  takeFiles(id: number, caller: string): KeptFile[] {
    const row = this.row(id);
    if (row.caller !== caller) throw new DomainError(404, 'Session not found');
    const live = this.live.get(id);
    if (!live) return [];
    const out = [...live.files, ...live.shots];
    live.files = [];
    live.shots = [];
    return out;
  }

  takeRemembered(id: number, caller: string): RememberedSignIn[] {
    const row = this.row(id);
    if (row.caller !== caller) throw new DomainError(404, 'Session not found');
    const live = this.live.get(id);
    if (!live) return [];
    const out = live.remembered;
    live.remembered = [];
    return out;
  }

  /** Yes or no to a send, download or payment. A yes carries it out, once. */
  async confirm(id: number, person: string, approve: boolean): Promise<SessionView> {
    const row = this.personRow(id, person);
    const live = this.tab(id);
    if (!live.wait || live.wait.reason !== 'confirm' || !live.wait.pending) throw new DomainError(409, 'Nothing waits for a yes');
    const wait = this.take(live)!;
    if (!approve) {
      this.event(id, 'declined', { what: wait.what }, row.person);
      this.resolve(id, wait, { status: 'declined', text: `The person said no to: ${wait.what}` });
      return this.viewOf(row);
    }
    this.event(id, 'confirmed', { what: wait.what }, row.person);
    const { action, args } = wait.pending!;
    const ref = args.ref as string;
    await this.settle(id, wait, async () => {
      if (action === 'open') {
        const url = String(args.url);
        live.gate.sites.add(hostOf(url)!);
        this.event(id, 'visited', { url: url.slice(0, 300) }, row.person);
        await live.tab.navigate(url);
        return this.after(row, live, 'Opened after the person said yes.');
      }
      // Between question and yes the page went on running. What it would send
      // now is what the person was shown, or it is not sent.
      if (!wait.target || !sameTarget(wait.target, await live.tab.inspect(ref))) {
        this.event(id, 'not_sent', { what: wait.what, reason: 'the page changed after the question' }, 'service');
        return { status: 'declined', text: `Not done: the page changed what “${wait.target?.label ?? ref}” would send after the person was asked. Read the page again; asking again shows them the new state.` };
      }
      if (action === 'upload') {
        const file = live.offered.get(args.file as string);
        if (!file || !live.tab.upload) throw new DomainError(409, 'The file is no longer there');
        await live.tab.upload(ref, file.name, file.content);
        live.offered.delete(args.file as string);
        this.event(id, 'uploaded', { name: file.name, type: file.type, size: file.size, sha256: file.sha256, host: hostOf((await live.tab.state()).url) }, row.person);
        return this.after(row, live, `Uploaded “${file.name}” after the person said yes.`, true);
      }
      if (action === 'click') await live.tab.click(ref);
      else await live.tab.type(ref, String(args.text ?? ''), args.submit === true);
      this.event(id, 'action', { action, confirmed: true }, row.person);
      return this.after(row, live, `Done after the person said yes: ${wait.what}.`, true);
    });
    return this.viewOf(row);
  }

  async pause(id: number, person: string): Promise<SessionView> {
    const row = this.personRow(id, person);
    this.tab(id);
    if (this.state(id) === 'working') this.event(id, 'paused', null, row.person);
    return this.viewOf(row);
  }

  async resume(id: number, person: string): Promise<SessionView> {
    const row = this.personRow(id, person);
    const live = this.tab(id);
    if (this.state(id) !== 'paused') throw new DomainError(409, 'The browser is not paused');
    this.event(id, 'resumed', null, row.person);
    if (live.wait?.reason === 'stuck') await this.settle(id, this.take(live)!, () => this.after(row, live, 'The person let the agent go on.'));
    return this.viewOf(row);
  }

  /** The live picture, for the person only. */
  async frame(id: number, person: string): Promise<Buffer | null> {
    this.personRow(id, person);
    return this.tab(id).tab.frame();
  }

  /** End it: the run is over, its person stopped it, or its time is up. */
  async close(id: number, actor: string, reason: string): Promise<void> {
    const live = this.live.get(id);
    this.live.delete(id);
    if (this.state(id) !== 'closed') this.event(id, 'closed', { reason }, actor);
    if (live?.wait) this.resolve(id, this.take(live)!, { status: 'declined', text: `The browser session has ended: ${reason}`, ended: true });
    await live?.tab.close().catch(() => undefined);
  }

  async closeForCaller(id: number, caller: string): Promise<void> {
    this.ownRow(id, caller);
    await this.close(id, caller, 'the run is over');
  }

  async closeForPerson(id: number, person: string): Promise<void> {
    const row = this.personRow(id, person);
    await this.close(id, row.person, 'stopped by its person');
  }

  /** Every browser there is: the service stops, and they would outlive it. */
  async closeAll(reason: string): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.close(id, 'service', reason)));
  }

  /** Close what ran past its time. */
  async sweep(): Promise<number> {
    let closed = 0;
    for (const id of [...this.live.keys()]) {
      if (Date.parse(this.row(id).closes_at) <= this.now()) {
        await this.close(id, 'service', 'its time was up');
        closed += 1;
      }
    }
    return closed;
  }

  /**
   * The history of ended sessions after the retention period: the addresses
   * a person's agent visited are personal data, and kept no longer than the
   * run they belonged to. A session still open is never touched.
   */
  prune(): number {
    const days = this.opts.retentionDays ?? 90;
    const before = iso(this.now() - days * 86_400_000);
    const old = (this.db.prepare('SELECT id FROM sessions WHERE created_at < ?').all(before) as { id: number }[]).filter((r) => !this.live.has(r.id));
    const del = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    this.db.transaction(() => {
      for (const r of old) del.run(r.id);
    })();
    for (const r of old) this.done.delete(r.id);
    return old.length;
  }

  get openCount(): number {
    return this.live.size;
  }
}
