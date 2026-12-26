import type { NextFunction, Request, Response } from 'express';

/**
 * In-code transport hardening: a hand-rolled per-IP token-bucket rate limiter
 * (stricter bucket for /api/login), security headers, a default-deny CORS
 * policy with an env allowlist, and a socket timeout. No dependencies.
 *
 * `createApp` mounts this only when a config is passed — tests construct apps
 * without one, so suites stay unthrottled and deterministic. `index.ts` passes
 * `hardeningFromEnv()`, so every real boot is hardened.
 */

export interface HardeningConfig {
  /** Sustained requests/minute per IP (general bucket). 0 disables. */
  rateLimitRpm: number;
  /** Requests/minute per IP against POST /api/login. 0 disables. */
  loginRateLimitRpm: number;
  /** Allowed CORS origins. Empty = same-origin only (no CORS headers ever). */
  corsOrigins: string[];
  /** Emit Strict-Transport-Security (set behind HTTPS). */
  hsts: boolean;
  /** Socket inactivity timeout in ms. 0 disables. */
  requestTimeoutMs: number;
  /**
   * The shell origins allowed to embed this module in a frame.
   *
   * Empty — the default, and what every standalone install runs — keeps the
   * blanket `X-Frame-Options: DENY` below. Non-empty, these are the ONLY
   * `frame-ancestors` values: named origins, never a wildcard, because a shell
   * is a component of this same stack rather than a category of caller. It also
   * gates the handoff routes (`handoff.ts`), so embedding and
   * signing-in-from-the-shell are one operator decision, not two.
   *
   * A LIST rather than one value, because a stack may run more than one shell —
   * MOD-15 Workspace summarises modules, MOD-16 Mosaic frames them whole — and
   * a module has no reason to pick between them. It was a single value until a
   * second shell existed, at which point the provisioner's last write silently
   * won and the other shell framed nothing.
   */
  shellOrigins: string[];
  /**
   * Number of reverse proxies in front of this service (Express `trust proxy`).
   * 0 = trust nobody: `req.ip` is the socket peer. Behind the stack's Caddy
   * that peer is Caddy for every request, which collapses per-IP rate limiting
   * into one shared bucket and records the proxy in audit trails — so a
   * proxied deployment must set TRUST_PROXY=1. Never enable it when the
   * service is reachable directly: clients could then forge X-Forwarded-For.
   */
  trustProxy: number;
}

/**
 * Read TRUST_PROXY: a hop count, or "true"/"false". Defaults to 0 (off), so a
 * service exposed directly cannot be fooled by a forged X-Forwarded-For.
 *
 * Anything else stops the boot. `TRUST_PROXY=yes` behind Caddy used to read as
 * 0, which put every caller in one rate-limit bucket and wrote the proxy's
 * address into every audit trail — a mistake nobody would see until it hurt.
 */
export function trustProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '' || raw === 'false') return 0;
  if (raw === 'true') return 1;
  if (!/^\s*\d+\s*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`TRUST_PROXY must be a hop count, "true" or "false" — got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

/**
 * Read a non-negative numeric setting: unset or blank means the shipped
 * default, anything else must be a number >= 0 or the boot stops.
 *
 * `Number()` used to be trusted here, and it answers two ways that both cost
 * you the control the setting exists to provide. `Number('off')` is NaN, and
 * NaN is the dangerous one: it is not `<= 0`, so the limiter below looked
 * enabled, but every comparison inside a token bucket is false against NaN, so
 * it never refused a request — `RATE_LIMIT_RPM=off` silently shipped a service
 * with NO rate limiting at all, and nothing in the logs said so. `Number('')`
 * is 0, which disables the limiter outright, and an empty string is exactly
 * what an unset variable interpolated into a compose file yields — so blank
 * reads as unset, the default.
 *
 * A typo used to fall back to the default too, which kept the defence but hid
 * the mistake: whoever wrote `RATE_LIMIT_RPM=1200/min` believed in a limit
 * they did not have. Like `guard.ts` on secrets, the boot refuses instead and
 * names the variable. An explicit, deliberate `0` still disables, as documented.
 */
function nonNegativeNumber(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a number >= 0 (0 disables) — got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Read SHELL_ORIGIN, refusing anything that is not a bare origin.
 *
 * Same posture as the numeric readers above and as `guard.ts` on secrets: a
 * value that does not parse must stop the boot, not be quietly dropped.
 * Dropping it here would be the worst of the three outcomes — the module would
 * start, keep sending `X-Frame-Options: DENY`, and the operator would see an
 * empty frame in the Workspace with nothing in the logs explaining why.
 *
 * A path, query or fragment is refused rather than trimmed: `frame-ancestors`
 * matches origins, so `https://shell/app` does not mean what whoever typed it
 * thought it meant, and silently widening it to the whole origin is not our
 * decision to make.
 */
export function shellOriginsFromEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    // A trailing comma is a typo, not a request to allow nothing; skipping the
    // empty piece is the one lenience here.
    if (entry === '') continue;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`SHELL_ORIGIN must be absolute origins — got ${JSON.stringify(entry)}`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`SHELL_ORIGIN must be http or https — got ${JSON.stringify(entry)}`);
    }
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      throw new Error(`SHELL_ORIGIN must be origins with no path — got ${JSON.stringify(entry)}`);
    }
    seen.add(url.origin);
  }
  return [...seen];
}

export function hardeningFromEnv(env: NodeJS.ProcessEnv = process.env): HardeningConfig {
  return {
    rateLimitRpm: nonNegativeNumber('RATE_LIMIT_RPM', env.RATE_LIMIT_RPM, 600),
    shellOrigins: shellOriginsFromEnv(env.SHELL_ORIGIN),
    loginRateLimitRpm: nonNegativeNumber('LOGIN_RATE_LIMIT_RPM', env.LOGIN_RATE_LIMIT_RPM, 20),
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    hsts: env.HSTS === 'true' || env.NODE_ENV === 'production',
    requestTimeoutMs: nonNegativeNumber('REQUEST_TIMEOUT_MS', env.REQUEST_TIMEOUT_MS, 30_000),
    trustProxy: trustProxyHops(env.TRUST_PROXY),
  };
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** How long a bucket may sit untouched before a prune may drop it. */
const BUCKET_TTL_MS = 120_000;
/** Minimum gap between prunes, so a full scan cannot run per request. */
const PRUNE_INTERVAL_MS = 60_000;

/** Continuous-refill token bucket keyed by IP. Burst capacity = one minute's quota. */
function makeLimiter(rpm: number, now: () => number) {
  const buckets = new Map<string, Bucket>();
  let prunedAt = -Infinity;
  const take = (ip: string): boolean => {
    // Written as `!(rpm > 0)` rather than `rpm <= 0` so a non-finite rpm
    // disables the limiter visibly instead of slipping past this line and
    // then permitting everything anyway through NaN bucket arithmetic.
    // `hardeningFromEnv` already refuses such values; this is the backstop
    // for a config assembled in code.
    if (!(rpm > 0)) return true;
    const at = now();
    // Prune so the map cannot grow without bound — but at most once a minute.
    // The scan is O(size), and the old unconditional `size > 10_000` check ran
    // it on EVERY request once that many distinct IPs were live, which is the
    // load a flood produces: the limiter's own bookkeeping became the more
    // expensive half of the request.
    if (buckets.size > 10_000 && at - prunedAt > PRUNE_INTERVAL_MS) {
      prunedAt = at;
      for (const [key, b] of buckets) if (at - b.updatedAt > BUCKET_TTL_MS) buckets.delete(key);
    }
    const bucket = buckets.get(ip) ?? { tokens: rpm, updatedAt: at };
    bucket.tokens = Math.min(rpm, bucket.tokens + ((at - bucket.updatedAt) / 60_000) * rpm);
    bucket.updatedAt = at;
    if (bucket.tokens < 1) {
      buckets.set(ip, bucket);
      return false;
    }
    bucket.tokens -= 1;
    buckets.set(ip, bucket);
    return true;
  };
  /** Give back what `take` took, never more than the bucket holds. */
  const refund = (ip: string): void => {
    const bucket = buckets.get(ip);
    if (bucket) bucket.tokens = Math.min(rpm, bucket.tokens + 1);
  };
  return { take, refund };
}

/**
 * A sign-in answer that says the password held: a session, or the question
 * for the second factor (PS-01's contract — server/sso.ts `secondFactorAnswer`).
 */
function passwordHeld(status: number, body: unknown): boolean {
  if (status < 400) return true;
  const details = (body as { details?: { field?: unknown; message?: unknown }[] } | null)?.details;
  return status === 401 && Array.isArray(details) && details.some((d) => d?.field === 'otp' && (d.message === 'is required' || d.message === 'must be set up'));
}

export function hardeningMiddleware(config: HardeningConfig, now: () => number = Date.now) {
  const general = makeLimiter(config.rateLimitRpm, now);
  const login = makeLimiter(config.loginRateLimitRpm, now);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (config.requestTimeoutMs > 0) req.socket.setTimeout?.(config.requestTimeoutMs);

    // ── Security headers ───────────────────────────────────────────────
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Framing: denied outright unless the operator named a shell origin.
    //
    // The two headers are deliberately never sent together. X-Frame-Options
    // has no syntax for "this one origin" that every browser agrees on
    // (`ALLOW-FROM` is dead), and where both are present browsers prefer the
    // CSP — so emitting DENY alongside `frame-ancestors` would be a header
    // that reads as a refusal, is ignored, and misleads whoever audits it.
    if (config.shellOrigins.length > 0) {
      res.setHeader('Content-Security-Policy', `frame-ancestors ${config.shellOrigins.join(' ')}`);
    } else {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (config.hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

    // ── CORS: default deny; allowlisted origins get standard headers ───
    const origin = req.headers.origin;
    if (typeof origin === 'string' && config.corsOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Service-Token');
        res.status(204).end();
        return;
      }
    }

    // ── Rate limiting ──────────────────────────────────────────────────
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    // Normalised because Express routes `/api/LOGIN` and `/api/login/` to the
    // login handler too; an exact match would let those guesses ride the far
    // larger general bucket. Sub-paths (PS-01's `/api/login/mfa`) count as login.
    const loginPath = req.path.toLowerCase().replace(/\/+$/, '');
    const isLogin = req.method === 'POST' && (loginPath === '/api/login' || loginPath.startsWith('/api/login/'));
    if (!(isLogin ? login : general).take(ip)) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    if (isLogin) {
      // The login limit is against guessing, and an office is one address: a
      // hundred people signing in at eight must not lock each other out. What
      // is counted is therefore the wrong password, not the right one.
      const json = res.json.bind(res);
      res.json = (body: unknown) => {
        if (passwordHeld(res.statusCode, body)) login.refund(ip);
        return json(body);
      };
    }

    next();
  };
}
