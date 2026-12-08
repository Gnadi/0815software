import type express from 'express';
import type Database from 'better-sqlite3';
import type { AccessRule, BrowserClient, BrowserInput, IntegrationClient } from '@0815software/platform-clients';
import { ServiceError } from '@0815software/platform-clients';
import type { AuthConfig } from './auth.js';
import { actorOf } from './auth.js';
import { agentRow, DomainError } from './agents.js';
import type { PlatformHooks } from './platform.js';

/**
 * The browser's screen (docs/AI-AGENTS-BROWSER.md § 4b): the person whose run
 * it is watches the browser live, takes over to sign in, says yes or no to
 * what would leave, pauses or stops it. PS-13 holds the browser and refuses
 * everyone but that person; this module only ever asks for the signed-in
 * person — never someone else, never the admin on another's behalf.
 *
 * `view` suffices for all of it: whoever may run a published agent for
 * themselves must be able to sign in for it and say no to it.
 */
export const SCREEN_ACCESS_RULES: readonly AccessRule[] = [
  { method: 'POST', path: '/api/screens/:id/takeover', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/input', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/give-back', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/confirm', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/pause', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/resume', access: 'view' },
  { method: 'POST', path: '/api/screens/:id/stop', access: 'view' },
  // Their own remembered sign-ins: anyone who can sign in for an agent can forget it again.
  { method: 'DELETE', path: '/api/sign-ins/:id', access: 'view' },
  // Sign-in websites people confirmed for themselves: the admin's to see and block (§ 6).
  { method: 'GET', path: '/api/login-sites', access: 'manage' },
  { method: 'POST', path: '/api/login-sites/block', access: 'manage' },
  { method: 'POST', path: '/api/login-sites/unblock', access: 'manage' },
];

/** PS-05's remembered sign-ins (docs/AI-AGENTS-BROWSER.md § 4b), always the signed-in person's own. */
export type SignInApi = Pick<IntegrationClient, 'listBrowserSignIns' | 'forgetBrowserSignIn'>;


export type ScreenApi = Pick<BrowserClient, 'sessions' | 'view' | 'frame' | 'takeOver' | 'input' | 'giveBack' | 'confirm' | 'pause' | 'resume' | 'stop'> &
  Partial<Pick<BrowserClient, 'loginSites' | 'blockLoginSite' | 'unblockLoginSite'>>;

/** `<connector>:mod-18:run-<id>` — the ref PS-05 gives a run's session — to the run. */
export function runOfRef(ref: string): number | null {
  const m = /:mod-18:run-(\d+)$/.exec(ref);
  return m ? Number(m[1]) : null;
}

const idOf = (req: express.Request) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, 'Browser not found');
  return n;
};
const body = (req: express.Request) => (req.body ?? {}) as Record<string, unknown>;

function inputOf(raw: unknown): BrowserInput {
  const e = (raw ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (e.type === 'click' && n(e.x) !== null && n(e.y) !== null) return { type: 'click', x: n(e.x)!, y: n(e.y)! };
  if (e.type === 'scroll' && n(e.dy) !== null) return { type: 'scroll', x: n(e.x) ?? 0, y: n(e.y) ?? 0, dy: n(e.dy)! };
  if (e.type === 'key' && typeof e.key === 'string' && e.key.length <= 20) return { type: 'key', key: e.key };
  if (e.type === 'text' && typeof e.text === 'string' && e.text.length <= 500) return { type: 'text', text: e.text };
  throw new DomainError(422, 'Validation failed', [{ field: 'event', message: 'is a click, scroll, key or text' }]);
}

export function mountScreens(
  app: express.Express,
  {
    db,
    api,
    signIns,
    auth,
    platform,
    answered,
  }: {
    db: Database.Database;
    api: ScreenApi | null;
    signIns: SignInApi | null;
    auth: AuthConfig;
    platform: PlatformHooks;
    /** The person gave the browser back or answered: a run that paused waiting for them goes on. */
    answered?: (runId: number, person: string) => void;
  },
): void {
  const through = async <T>(work: (api: ScreenApi) => Promise<T>): Promise<T> => {
    if (!api) throw new DomainError(503, 'No browser service: set BROWSER_URL to PS-13');
    try {
      return await work(api);
    } catch (err) {
      if (err instanceof ServiceError) throw new DomainError(err.status >= 500 ? 502 : err.status, err.message);
      throw new DomainError(502, `The browser service did not answer: ${(err as Error).message}`);
    }
  };
  // Who did what with the browser; what they typed is nowhere.
  /** After an answer: the run behind the session, if it paused waiting for it, goes on. */
  const goOn = (out: unknown, person: string): void => {
    const ref = (out as { session?: { ref?: unknown } } | null)?.session?.ref;
    const runId = typeof ref === 'string' ? runOfRef(ref) : null;
    if (runId !== null && answered) {
      try {
        answered(runId, person);
      } catch {
        // Not this person's run, or no longer paused: the answer stands either way.
      }
    }
  };
  const audit = (res: express.Response, action: string, id: number, after?: unknown) =>
    void platform.audit({ actor: actorOf(res, auth), action: `browser.${action}`, resource: `browser:${id}`, after });

  app.get('/api/screens', async (_req, res) => {
    if (!api) {
      res.json({ available: false, screens: [] });
      return;
    }
    const { sessions } = await through((a) => a.sessions(actorOf(res, auth)));
    res.json({ available: true, screens: sessions.map((s) => ({ ...s, run_id: runOfRef(s.ref) })) });
  });

  app.get('/api/screens/:id', async (req, res) => {
    const { session } = await through((a) => a.view(idOf(req), actorOf(res, auth)));
    res.json({ screen: { ...session, run_id: runOfRef(session.ref) } });
  });

  app.get('/api/screens/:id/frame', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await through((a) => a.frame(idOf(req), actorOf(res, auth))));
  });

  app.post('/api/screens/:id/takeover', async (req, res) => {
    const id = idOf(req);
    const confirmSite = body(req).confirm_site === true;
    const out = await through((a) => a.takeOver(id, actorOf(res, auth), confirmSite));
    audit(res, 'taken_over', id, { host: out.session.host, confirmed_site: confirmSite });
    res.json(out);
  });

  // Passed on, recorded nowhere: this is where a password goes through.
  app.post('/api/screens/:id/input', async (req, res) => {
    const id = idOf(req);
    const event = inputOf(body(req).event);
    await through((a) => a.input(id, actorOf(res, auth), event));
    res.status(204).end();
  });

  app.post('/api/screens/:id/give-back', async (req, res) => {
    const id = idOf(req);
    // Remember the sign-in for later runs of this agent: the website's
    // cookies, kept encrypted by PS-05 for at most 30 days — never the password.
    const remember = body(req).remember === true;
    const out = await through((a) => a.giveBack(id, actorOf(res, auth), remember));
    audit(res, 'given_back', id, remember ? { remembered: true } : undefined);
    goOn(out, actorOf(res, auth));
    res.json(out);
  });

  app.post('/api/screens/:id/confirm', async (req, res) => {
    const id = idOf(req);
    const approve = body(req).approve;
    if (typeof approve !== 'boolean') throw new DomainError(422, 'Validation failed', [{ field: 'approve', message: 'must be true or false' }]);
    const what = (await through((a) => a.view(id, actorOf(res, auth)))).session.waiting?.what ?? null;
    const out = await through((a) => a.confirm(id, actorOf(res, auth), approve));
    audit(res, approve ? 'confirmed' : 'declined', id, { what });
    goOn(out, actorOf(res, auth));
    res.json(out);
  });

  app.post('/api/screens/:id/pause', async (req, res) => {
    const id = idOf(req);
    const out = await through((a) => a.pause(id, actorOf(res, auth)));
    audit(res, 'paused', id);
    res.json(out);
  });

  app.post('/api/screens/:id/resume', async (req, res) => {
    const id = idOf(req);
    const out = await through((a) => a.resume(id, actorOf(res, auth)));
    audit(res, 'resumed', id);
    res.json(out);
  });

  app.post('/api/screens/:id/stop', async (req, res) => {
    const id = idOf(req);
    await through((a) => a.stop(id, actorOf(res, auth)));
    audit(res, 'stopped', id);
    res.json({ ok: true });
  });

  // ── The admin: sign-in websites people confirmed, blocked ones ──────
  const host = (req: express.Request) => {
    const h = body(req).host;
    if (typeof h !== 'string' || h.trim() === '') throw new DomainError(422, 'Validation failed', [{ field: 'host', message: 'is required' }]);
    return h.trim().toLowerCase();
  };
  app.get('/api/login-sites', async (_req, res) => {
    if (!api?.loginSites) {
      res.json({ available: false, confirmed: [], blocked: [] });
      return;
    }
    res.json({ available: true, ...(await through((a) => a.loginSites!())) });
  });
  app.post('/api/login-sites/block', async (req, res) => {
    const h = host(req);
    const out = await through((a) => a.blockLoginSite!(h, actorOf(res, auth)));
    void platform.audit({ actor: actorOf(res, auth), action: 'browser.login_site_blocked', resource: `login-site:${h}` });
    res.json(out);
  });
  app.post('/api/login-sites/unblock', async (req, res) => {
    const h = host(req);
    const out = await through((a) => a.unblockLoginSite!(h));
    void platform.audit({ actor: actorOf(res, auth), action: 'browser.login_site_unblocked', resource: `login-site:${h}` });
    res.json(out);
  });

  // ── "Meine KI-Apps → Gespeicherte Anmeldungen" ─────────────────────
  const signInsThrough = async <T>(work: (api: SignInApi) => Promise<T>): Promise<T> => {
    if (!signIns) throw new DomainError(503, 'No connector gateway: set INTEGRATION_URL to PS-05');
    try {
      return await work(signIns);
    } catch (err) {
      if (err instanceof ServiceError) throw new DomainError(err.status >= 500 ? 502 : err.status, err.message);
      throw new DomainError(502, `The connector gateway did not answer: ${(err as Error).message}`);
    }
  };
  const titleOf = (ref: string): string | null => {
    const m = /^mod-18:agent-(\d+)$/.exec(ref);
    if (!m) return null;
    try {
      return agentRow(db, Number(m[1])).title;
    } catch {
      return null; // an agent deleted since: the sign-in still shows, and can be forgotten
    }
  };

  app.get('/api/sign-ins', async (_req, res) => {
    if (!signIns) {
      res.json({ available: false, sign_ins: [] });
      return;
    }
    const { sign_ins } = await signInsThrough((a) => a.listBrowserSignIns(actorOf(res, auth)));
    res.json({ available: true, sign_ins: sign_ins.map((s) => ({ ...s, agent_title: titleOf(s.agent) })) });
  });

  app.delete('/api/sign-ins/:id', async (req, res) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, 'Sign-in not found');
    await signInsThrough((a) => a.forgetBrowserSignIn(n, actorOf(res, auth)));
    void platform.audit({ actor: actorOf(res, auth), action: 'browser.sign_in_forgotten', resource: `sign-in:${n}` });
    res.status(204).end();
  });
}
