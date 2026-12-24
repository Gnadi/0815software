import { recordLeaver } from './leavers.js';
import { randomBytes } from 'node:crypto';
import { admit, type ServiceCaller } from './callers.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { holdsPermission, MODULE_ACCESS_LEVELS } from '../shared/module-access.js';
import { isPermission, PERMISSIONS, type Permission } from '../shared/types.js';
import {
  clearedCookie,
  COOKIE_NAME,
  createToken,
  dummyPasswordHash,
  hashPassword,
  nowIso,
  liveToken,
  parseBearer,
  parseCookies,
  placeOf,
  sessionCookie,
  sessionCookieOf,
  signOutToken,
  verifyPassword,
  type SessionConfig,
} from './auth.js';
import { DomainError, fail, pageParams, reqEmail, reqText } from './errors.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { requestError } from './request-errors.js';
import { forwardedClientIp, forwardedLoginLimiter, isLoginRequest } from './forwarded-login.js';
import { MIGRATIONS } from './db.js';
import { pendingCount } from './migrations.js';
import { renderMetrics, requestTelemetry, type Gauge } from './telemetry.js';
import {
  listRoles,
  mapOrg,
  mapUser,
  roleForOrg,
  rolePermissions,
  userPermissions,
  userRoles,
  type OrgRow,
  type UserRow,
} from './identity.js';
import { keySummary, mintApiKey, verifyApiKey, type ApiKeyRow } from './api-keys.js';
import { DelegationError, issueDelegation, listDelegations, revokeDelegation, verifyDelegation } from './delegations.js';
import { verifyProvidedToken } from './tokens.js';
import {
  approve,
  checkAuthorizeRequest,
  createClientResolver,
  errorRedirect,
  exchangeCode,
  listGrants,
  OAUTH_SCOPE,
  OAuthError,
  openRequest,
  refreshTokens,
  revokeGrant,
  revokeToken,
  signRequest,
  verifyAccessToken,
  type ClientFetch,
  pinnedClientFetch,
  revokeGrantsOf,
} from './authorization.js';
import { consentPage, errorPage, PAGE_CSP, PAGE_CSS, PAGE_JS, signInPage } from './authorize-page.js';
import {
  checkFactor,
  clearSecondFactor,
  consumeFactor,
  hasSecondFactor,
  mintMfaTicket,
  PENDING_TTL_MS,
  recoveryCodesLeft,
  renewRecoveryCodes,
  verifyMfaTicket,
  type UserMfaRow,
} from './mfa.js';
import { base32Decode, matchStep, newTotpSecret, otpauthUri } from './totp.js';
import { day, readerOf, said, t, tn } from './language.js';
import { deviceLabel, noopSecurityNotifier, rememberDevice, type SecurityNotifier } from './security-notify.js';
import { exportSubject } from './export.js';
import {
  clearFailures,
  delayFor,
  failureCount,
  pruneThrottle,
  realSleep,
  recordFailure,
  AttemptGuard,
  DEFAULT_THROTTLE,
  type SecondFactorLimits,
  type Sleep,
  type ThrottleConfig,
} from './throttle.js';
import {
  beginAuthorize,
  consumeState,
  fetchIdentity,
  isAllowedRedirect,
  isOAuthProvider,
  linkUser,
  mintLoginCode,
  mockIdentity,
  spendLoginCode,
  type FetchLike,
  type OAuthConfig,
} from './oauth.js';

const MIN_PASSWORD_LENGTH = 8;

/** How long an address counts as one the person signs in from. */
const PLACE_DAYS = 90;

interface Principal {
  kind: 'user' | 'api_key';
  orgId: number;
  userId: number | null;
  /** Of an API key: which one, for the security log. */
  keyPrefix?: string;
  permissions: Set<Permission>;
}

export interface AppOptions {
  db: Database.Database;
  session: SessionConfig;
  /** Configured OAuth providers; unconfigured providers use the mock IdP. */
  oauth?: OAuthConfig;
  /** Public base URL used to build OAuth redirect URIs. */
  selfBaseUrl?: string;
  /**
   * Whether an UNCONFIGURED provider may fall back to the offline mock IdP.
   * The mock resolves an identity with no credential at all, so it is a
   * development affordance only, and off unless asked for (`OAUTH_MOCK=true`,
   * which production refuses to boot with — `config.ts`).
   */
  allowMockIdp?: boolean;
  /**
   * Origins a post-login `redirect_uri` may point at, beyond this service's
   * own. The callback appends a login code to that URL, so anything not
   * listed here (and not a same-site path) is refused.
   */
  redirectAllowlist?: string[];
  /**
   * Org slugs where a real provider's unknown (verified) identity becomes a
   * new `member`. Default none: the authorize step's `org_slug` is chosen by
   * the caller. The mock IdP always provisions — it is credential-free and
   * development-only already.
   */
  autoProvisionOrgs?: string[];
  /** Injectable clock; defaults to the wall clock. */
  now?: () => number;
  /** Per-account login backoff. */
  throttle?: ThrottleConfig;
  /** Injectable sleep so tests exercise the backoff without waiting for it. */
  sleep?: Sleep;
  /** Caps on second-factor guessing (server/throttle.ts `AttemptGuard`). */
  secondFactorLimits?: SecondFactorLimits;
  /** Injectable fetch for the OAuth token/userinfo exchange (tests). */
  fetch?: FetchLike;
  /** Rate limiting / security headers / CORS; omitted in tests, set on boot. */
  hardening?: HardeningConfig;
  /** Emit one JSON log line per request (default false; index.ts passes true). */
  logRequests?: boolean;
  /** Security events to the person, through PS-03 (server/security-notify.ts). */
  securityNotify?: SecurityNotifier;
  /**
   * Record who left (disabled or erased) for PS-02 (server/leavers.ts). True
   * only with WORKFLOW_URL; false records nothing.
   */
  recordLeavers?: boolean;
  /** Machines that may call `/api/directory/holders` (scope `directory`). None = route closed. */
  callers?: readonly ServiceCaller[];
  /**
   * PS-01 as the OAuth authorization server for MCP addresses
   * (server/authorization.ts). `resources` are the addresses tokens may be
   * issued for (OAUTH_RESOURCES); none = the whole flow answers 404.
   */
  authorizationServer?: {
    resources: readonly string[];
    /** Fetches Client ID Metadata Documents; defaults to the global fetch. */
    clientFetch?: ClientFetch;
    /** http://localhost client ids — tests and local development only. */
    allowLoopbackClients?: boolean;
  };
}

function idParam(req: Request, name = 'id'): number | null {
  const raw = req.params[name] as string;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createApp({
  db,
  session,
  oauth = {},
  selfBaseUrl = `http://localhost:4001`,
  allowMockIdp = false,
  redirectAllowlist = [],
  autoProvisionOrgs = [],
  now = Date.now,
  throttle = DEFAULT_THROTTLE,
  sleep = realSleep,
  secondFactorLimits,
  fetch: injectedFetch,
  hardening,
  logRequests,
  securityNotify = noopSecurityNotifier,
  recordLeavers = false,
  callers = [],
  authorizationServer,
}: AppOptions): express.Express {
  // Compute the equal-work dummy hash now, at startup and off the event loop,
  // so no request ever pays for generating it. Otherwise the first login
  // against an unknown account would be measurably slower than every later
  // one — a timing difference this hash exists to remove.
  void dummyPasswordHash();

  const app = express();
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    const direct = hardeningMiddleware(hardening);
    // A sign-in a module forwards for its user is limited per (user's
    // address, account) below instead of per socket — every user of one
    // module would otherwise share one login bucket. See forwarded-login.ts.
    const forwarded = hardeningMiddleware({ ...hardening, loginRateLimitRpm: 0 });
    app.use((req, res, next) =>
      (isLoginRequest(req) && forwardedClientIp(req, callers) !== null ? forwarded : direct)(req, res, next),
    );
  }
  app.use(requestTelemetry({ service: 'ps-01', log: logRequests === true }));
  app.use(express.json({ limit: '256kb' }));
  if (hardening) app.use(forwardedLoginLimiter(hardening.loginRateLimitRpm, callers));

  const attempts = new AttemptGuard(secondFactorLimits);

  /** 429 with the wait, for the two refusals below that are about time, not credentials. */
  const tooMany = (res: Response, message: string, retryMs: number): never => {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
    fail(429, message);
  };

  /** The person's own address: a module that signs them in passes it on (forwarded-login.ts). */
  const sourceOf = (req: Request): string => forwardedClientIp(req, callers) ?? req.ip ?? 'unknown';

  /**
   * Under which name an attempt is counted and waits. From an address this
   * person signed in from within PLACE_DAYS: a name of its own. From anywhere
   * else: the account's, whether or not it exists — an unknown place looks the
   * same for a real address and an invented one.
   */
  const laneOf = (req: Request, user: UserRow | undefined, email: string): string => {
    // One line, so that a made-up address cannot name a lane kept for a person.
    if (!user) return email.replace(/\s+/g, ' ');
    const place = placeOf(session, sourceOf(req));
    const known = db.prepare('SELECT 1 FROM login_places WHERE user_id = ? AND place = ? AND last_at >= ?').get(user.id, place, now() - PLACE_DAYS * 86_400_000);
    return known ? `${email}\n${place}` : email;
  };
  const rememberPlace = (req: Request, user: UserRow): void => {
    db.prepare('DELETE FROM login_places WHERE user_id = ? AND last_at < ?').run(user.id, now() - PLACE_DAYS * 86_400_000);
    db.prepare('INSERT INTO login_places (user_id, place, last_at) VALUES (?, ?, ?) ON CONFLICT (user_id, place) DO UPDATE SET last_at = excluded.last_at').run(user.id, placeOf(session, sourceOf(req)), now());
  };

  /** Run `attempt` holding a slot of the account; one more attempt from the same place is 429 at once. */
  const oneAtATime = async (req: Request, res: Response, orgSlug: string, lane: string, attempt: () => Promise<void>): Promise<void> => {
    const release = attempts.enter(orgSlug, lane, sourceOf(req));
    if (!release) return tooMany(res, 'Another sign-in for this account is in progress', 1_000);
    try {
      await attempt();
    } finally {
      release();
    }
  };

  const doFetch: FetchLike =
    injectedFetch ?? (globalThis.fetch as unknown as FetchLike);

  const orgBySlug = db.prepare('SELECT * FROM organizations WHERE slug = ?');
  const orgById = db.prepare('SELECT * FROM organizations WHERE id = ?');
  const userById = db.prepare('SELECT * FROM users WHERE id = ?');
  const userByOrgEmail = db.prepare('SELECT * FROM users WHERE org_id = ? AND email = ?');

  /** `user_id` is whom an event is about; `by_user_id` who did it, when that is someone else. */
  const byOf = (req: Request, subject: number | null): Record<string, unknown> => {
    const p = req.res?.locals.principal as Principal | undefined;
    if (!p || p.userId === subject) return {};
    return p.userId === null ? { by_api_key: p.keyPrefix } : { by_user_id: p.userId };
  };

  const logEvent = (
    type: string,
    orgId: number | null,
    userId: number | null,
    req: Request,
    meta: Record<string, unknown> = {},
  ): void => {
    db.prepare(
      `INSERT INTO auth_events (org_id, user_id, type, ip, meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(orgId, userId, type, req.ip ?? null, JSON.stringify({ ...meta, ...byOf(req, userId) }), nowIso(now()));
  };

  const principalOf = (res: Response): Principal => res.locals.principal as Principal;
  const userRowOf = (res: Response): UserRow => res.locals.userRow as UserRow;

  const require = (res: Response, perm: Permission): void => {
    if (!principalOf(res).permissions.has(perm)) {
      fail(403, `Missing required permission: ${perm}`);
    }
  };

  /**
   * No principal may hand out authority it does not itself hold.
   *
   * `role:write`, `apikey:write` and `user:write` are permissions to ADMINISTER
   * grants, not to invent them. Without this cap an Administrator — who
   * deliberately lacks `org:write` — could reach it four ways: mint an unscoped
   * API key (which carried the whole catalogue), define a custom role granting
   * it, assign themselves the Owner role, or create a new user that already
   * holds it and log in as that (the caller picks the password). Each turned
   * "may manage users, roles and keys" into "may become the Owner", which is
   * the escalation the role split exists to prevent.
   */
  const requireGrantable = (res: Response, granted: readonly Permission[]): void => {
    const held = principalOf(res).permissions;
    const excess = [...new Set(granted)].filter((p) => !holdsPermission(held, p)).sort();
    if (excess.length > 0) {
      fail(403, `Cannot grant a permission you do not hold: ${excess.join(', ')}`);
    }
  };

  /**
   * No principal may SEIZE an account that outranks it.
   *
   * `requireGrantable` above caps every route that hands out authority. This is
   * the mirror image, and it had no cap at all: acting on an account that
   * already holds more than the caller does. An Administrator deliberately
   * lacks `org:write`, and `user:write` is the entire authorization for the
   * administrative password reset — so it could reset the OWNER's password and
   * then log in with the password it had just chosen. Four locked doors and an
   * open fifth, leading to the same place.
   *
   * Disabling and erasing are here for the neighbouring reason: neither hands
   * the caller anything, but both remove the one account that could have
   * stopped them, which is the half of "may become the Owner" that does not
   * need a login.
   *
   * Expressed as permission CONTAINMENT rather than a role ladder, because a
   * custom role has no rank and an Owner-equivalent custom role must be caught
   * too — and because containment is the same test `requireGrantable` applies,
   * read in the other direction. Equal authority is not "above": one Owner may
   * rotate another's password, and anyone may change their own.
   *
   * Deliberately NOT applied to `sessions/revoke`: signing someone out changes
   * nothing about what their account can do, they recover by logging in again,
   * and it is the "I lost my laptop" button an administrator should be able to
   * press on anyone's behalf.
   */
  const requireNotAbove = (res: Response, target: UserRow): void => {
    const held = principalOf(res).permissions;
    const excess = userPermissions(db, target.id)
      .filter((perm) => !holdsPermission(held, perm))
      .sort();
    if (excess.length > 0) {
      fail(403, `Cannot act on an account that holds a permission you do not: ${excess.join(', ')}`);
    }
  };

  const issueSession = (res: Response, user: UserRow): string => {
    const token = createToken(
      session,
      { userId: user.id, orgId: user.org_id, tokenVersion: user.token_version },
      now(),
    );
    res.setHeader('Set-Cookie', sessionCookie(session, token));
    return token;
  };

  /**
   * Pass only when the account needs no second factor, or `otp` satisfies it.
   *
   * Three refusals, told apart by `details` so a login form knows what to
   * show (a module's `server/sso.ts` passes them through unchanged):
   *  - `is required`  — the account has a factor and no code came;
   *  - `must be set up` — the organization requires a factor and this person
   *    has none yet: the answer carries `mfa_setup` (secret and otpauth URI)
   *    so the form can show the QR code, and the next attempt's code switches
   *    it on — enrolment inside the sign-in, for a person who could not sign
   *    in to enrol anywhere else;
   *  - `is invalid`   — a wrong code: on the throttle and on the trail like a
   *    wrong password.
   *
   * Returns the recovery codes when this sign-in just enrolled the person;
   * they are shown once, by whoever renders the answer.
   */
  const secondFactorGate = (
    req: Request,
    user: UserMfaRow,
    org: OrgRow,
    otp: unknown,
    { email, lane }: { email: string; lane: string },
    waited: number,
    res: Response,
    ticket: { value: string; expiresAt: number } | null,
  ): { recoveryCodes: string[] | null } => {
    const noCode = otp === undefined || otp === null || otp === '';
    if (!noCode && (hasSecondFactor(user) || orgRequiresMfa(org))) {
      const locked = attempts.lockedFor(org.slug, email, now());
      if (locked > 0) {
        logEvent('mfa_failed', user.org_id, user.id, req, { locked_ms: locked });
        tooMany(res, 'Too many wrong codes for this account — try again later', locked);
      }
    }
    const wrongCode = (extra: Record<string, unknown> = {}): never => {
      recordFailure(db, org.slug, lane, throttle, now());
      attempts.recordSecondFactorFailure(org.slug, email, ticket, now());
      noteThrottle(user, org.slug, lane);
      logEvent('mfa_failed', user.org_id, user.id, req, { delayed_ms: waited });
      throw new DomainError(401, 'Invalid code', [{ field: 'otp', message: 'is invalid' }], extra);
    };

    if (hasSecondFactor(user)) {
      if (noCode) fail(401, 'A second factor is required', [{ field: 'otp', message: 'is required' }]);
      const verdict = checkFactor(db, user, otp, now());
      // A code another request spent a moment ago is a replay, and counts as one.
      if (!verdict.ok || !consumeFactor(db, user, verdict, now())) return wrongCode();
      if (verdict.via === 'recovery') {
        const left = recoveryCodesLeft(db, user.id);
        logEvent('recovery_code_used', user.org_id, user.id, req, { left });
        securityNotify({
          kind: 'recovery-code-used',
          email: user.email,
          detail: [tn(left, '{n} recovery code is left.', '{n} recovery codes are left.'), left <= 2 && t('Create new ones in your account.')].filter(Boolean).join(' '),
          key: `${user.id}:${verdict.codeId}`,
        });
      }
      return { recoveryCodes: null };
    }
    if (!orgRequiresMfa(org)) return { recoveryCodes: null };

    // The organization requires a factor this person does not have. Keep one
    // pending secret for its lifetime, so the QR code scanned on the first
    // attempt is still the one the second attempt is checked against.
    const fresh =
      user.totp_pending_secret && user.totp_pending_at && now() - Date.parse(user.totp_pending_at) <= PENDING_TTL_MS;
    const secret = fresh ? user.totp_pending_secret! : newTotpSecret();
    if (!fresh) {
      db.prepare('UPDATE users SET totp_pending_secret = ?, totp_pending_at = ? WHERE id = ?').run(secret, nowIso(now()), user.id);
    }
    const setup = { mfa_setup: { secret, otpauth_uri: otpauthUri(secret, org.name, user.email) } };
    if (noCode) {
      throw new DomainError(401, 'Set up two-factor sign-in to continue', [{ field: 'otp', message: 'must be set up' }], setup);
    }
    const step = typeof otp === 'string' ? matchStep(base32Decode(secret), otp.replace(/\s/g, ''), now()) : null;
    if (step === null) return wrongCode(setup);
    db.prepare(
      `UPDATE users SET totp_secret = ?, totp_enabled_at = ?, totp_last_step = ?,
                        totp_pending_secret = NULL, totp_pending_at = NULL, token_version = token_version + 1
       WHERE id = ?`,
    ).run(secret, nowIso(now()), step, user.id);
    logEvent('mfa_enabled', user.org_id, user.id, req, { during: 'login' });
    securityNotify({ kind: 'mfa-enabled', email: user.email, detail: null, key: `${user.id}:${step}` });
    return { recoveryCodes: renewRecoveryCodes(db, user.id, now()) };
  };

  const orgRequiresMfa = (org: OrgRow): boolean => (org as OrgRow & { mfa_required?: number }).mfa_required === 1;

  /**
   * The moment an account crosses into the backoff is the moment its owner
   * should hear about it — once per window, not once per guess.
   */
  const noteThrottle = (user: UserRow | undefined, orgSlug: string, lane: string): void => {
    if (!user) return;
    if (failureCount(db, orgSlug, lane, throttle, now()) !== throttle.threshold) return;
    securityNotify({
      kind: 'login-throttled',
      email: user.email,
      detail: t('{n} failed sign-ins in a row. If that was not you, change your password and turn on two-factor sign-in.', { n: throttle.threshold }),
      key: `${user.id}:${Math.floor(now() / throttle.windowMs)}`,
    });
  };

  /** After a successful sign-in: note the device, and tell the person if it is new. */
  const noteDevice = (req: Request, user: UserRow, hint: unknown): void => {
    const h = (hint ?? {}) as { user_agent?: unknown; ip?: unknown };
    const ua = typeof h.user_agent === 'string' ? h.user_agent : req.headers['user-agent'];
    const label = deviceLabel(ua);
    if (!label) return;
    if (!rememberDevice(db, user.id, label, now())) return;
    const ip = typeof h.ip === 'string' && h.ip.length <= 64 ? h.ip : req.ip;
    logEvent('new_device', user.org_id, user.id, req, { device: label });
    const at = nowIso(now());
    securityNotify({
      kind: 'new-device',
      email: user.email,
      detail: [said(label), ip, `${day(at)} ${at.slice(11, 16)} UTC. ${t('If that was not you, change your password.')}`].filter(Boolean).join(' · '),
      key: `${user.id}:${label}`,
    });
  };

  // ── Public routes ──────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  /**
   * Domain gauges. This service published none until now — and it is the one
   * where the thing worth paging on is most obvious.
   *
   * `login_throttle` already holds a row per (organization, email) that has
   * failed recently, and `server/throttle.ts` exists because a password spray
   * spreads over many source addresses and the per-IP limiter cannot see it.
   * The count of accounts currently past the backoff threshold IS that signal:
   * one is somebody who mistyped, a dozen at once is an attack in progress, and
   * before this nothing outside the database could tell the difference.
   *
   * Read at scrape time, and only over the live window, so a quiet deployment
   * reports 0 rather than a growing historical total.
   */
  const gauges: Gauge[] = [
    {
      name: 'identity_throttled_accounts',
      help: 'Accounts currently past the failed-login backoff threshold (a spray shows up here).',
      value: () =>
        (
          db
            .prepare('SELECT COUNT(*) AS n FROM login_throttle WHERE fails >= ? AND updated_at >= ?')
            .get(throttle.threshold, nowIso(now() - throttle.windowMs)) as { n: number }
        ).n,
    },
  ];

  // Readiness: DB reachable and schema fully migrated (liveness is /api/health).
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      const pending = pendingCount(db, MIGRATIONS);
      if (pending > 0) {
        res.status(503).json({ ready: false, pending_migrations: pending });
        return;
      }
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  app.get('/api/metrics', (_req, res) => {
    res.type('text/plain').send(renderMetrics('ps-01', gauges));
  });

  app.post('/api/login', (req, res, next) => {
    void (async () => {
      const b = body(req);
      const orgSlug = typeof b.org_slug === 'string' ? b.org_slug.trim() : '';
      const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
      const password = typeof b.password === 'string' ? b.password : '';
      if (!orgSlug || !email || !password) {
        fail(422, 'org_slug, email and password are required');
      }
      const orgBefore = orgBySlug.get(orgSlug) as OrgRow | undefined;
      const lane = laneOf(req, orgBefore ? (userByOrgEmail.get(orgBefore.id, email) as UserRow | undefined) : undefined, email);
      await oneAtATime(req, res, orgSlug, lane, async () => {
        // Guessing at ONE account has to get expensive, however many addresses
        // the guesses come from — the per-IP limiter cannot see that. The wait
        // is paid before the attempt is judged, so every guess costs it, and it
        // is keyed on what was submitted, so the delay cannot be used to tell a
        // real account from an invented one. See server/throttle.ts.
        const waited = delayFor(failureCount(db, orgSlug, lane, throttle, now()), throttle);
        if (waited > 0) await sleep(waited);

        const org = orgBySlug.get(orgSlug) as OrgRow | undefined;
        const user =
          org && org.status === 'active'
            ? (userByOrgEmail.get(org.id, email) as UserRow | undefined)
            : undefined;
        // Always run scrypt exactly once — against the real hash when there is a
        // usable account, against the dummy otherwise — so response timing never
        // reveals whether the organization, the email, or an ACTIVE account
        // exists. (The previous form short-circuited on `status !== 'active'`,
        // which skipped the hash and made a suspended account answer measurably
        // faster than a live one.) The await puts that work on the threadpool
        // instead of the event loop; see server/auth.ts.
        const account = user && user.status === 'active' ? user : undefined;
        const ok = await verifyPassword(password, account ? account.password_hash : await dummyPasswordHash());

        if (!account || !ok) {
          recordFailure(db, orgSlug, lane, throttle, now());
          noteThrottle(account, orgSlug, lane);
          logEvent('login_fail', org?.id ?? null, user?.id ?? null, req, { email, delayed_ms: waited });
          fail(401, 'Invalid organization, email or password');
        }

        // With a second factor on the account, the password alone is half a
        // login. Only after the code also holds does the backoff end — clearing
        // it on the password would hand anyone who has the password a fresh
        // budget of cheap guesses at the six digits.
        const { recoveryCodes } = secondFactorGate(req, account as UserMfaRow, org!, b.otp, { email, lane }, waited, res, null);
        attempts.clearSecondFactor(orgSlug, email);

        // A correct password ends the backoff: the legitimate owner pays the
        // wait once, not for as long as someone else keeps guessing.
        clearFailures(db, orgSlug, lane);
        pruneThrottle(db, throttle, now());
        // Re-read: enrolling during this sign-in bumped token_version.
        const signedIn = userById.get(account.id) as UserRow;
        const token = issueSession(res, signedIn);
        logEvent('login_ok', signedIn.org_id, signedIn.id, req, hasSecondFactor(signedIn) ? { mfa: true } : {});
        logEvent('token_issued', signedIn.org_id, signedIn.id, req);
        rememberPlace(req, signedIn);
        noteDevice(req, signedIn, b.device);
        res.json({ token, user: mapUser(signedIn), ...(recoveryCodes ? { recovery_codes: recoveryCodes } : {}) });
      });
    })().catch(next);
  });

  /**
   * The second half of a provider sign-in on an account with a second factor:
   * the callback handed out a ticket instead of a session (server/mfa.ts),
   * and this trades ticket + code for the session. Throttled on the same key
   * as the password form, so guessing the six digits here costs exactly what
   * guessing them there does.
   */
  app.post('/api/login/mfa', (req, res, next) => {
    void (async () => {
      const b = body(req);
      const ticket = verifyMfaTicket(session, b.mfa_ticket, now());
      // A ticket that has used up its wrong codes is as dead as an expired one.
      if (!ticket || attempts.ticketSpent(b.mfa_ticket)) fail(401, 'Invalid or expired sign-in ticket');
      const user = userById.get(ticket.userId) as UserMfaRow | undefined;
      const org = user ? (orgById.get(user.org_id) as OrgRow | undefined) : undefined;
      if (
        !user ||
        !org ||
        org.status !== 'active' ||
        user.status !== 'active' ||
        user.token_version !== ticket.tokenVersion ||
        !(hasSecondFactor(user) || orgRequiresMfa(org))
      ) {
        fail(401, 'Invalid or expired sign-in ticket');
      }
      const lane = laneOf(req, user, user.email);
      await oneAtATime(req, res, org.slug, lane, async () => {
        const waited = delayFor(failureCount(db, org.slug, lane, throttle, now()), throttle);
        if (waited > 0) await sleep(waited);
        const ticketRef = { value: b.mfa_ticket as string, expiresAt: ticket.expiresAt };
        const { recoveryCodes } = secondFactorGate(req, user, org, b.otp, { email: user.email, lane }, waited, res, ticketRef);
        attempts.clearSecondFactor(org.slug, user.email);
        clearFailures(db, org.slug, lane);
        const signedIn = userById.get(user.id) as UserRow;
        const token = issueSession(res, signedIn);
        logEvent('login_ok', signedIn.org_id, signedIn.id, req, { via: 'mfa_ticket', mfa: true });
        logEvent('token_issued', signedIn.org_id, signedIn.id, req);
        rememberPlace(req, signedIn);
        noteDevice(req, signedIn, b.device);
        res.json({ token, user: mapUser(signedIn), ...(recoveryCodes ? { recovery_codes: recoveryCodes } : {}) });
      });
    })().catch(next);
  });

  app.post('/api/logout', (req, res) => {
    const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
    if (token) signOutToken(db, session, token, now());
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ ok: true });
  });

  // The cross-service contract: validate a PS-01 credential (session token or
  // psk_ API key) and return its claims + permissions. PUBLIC — the presented
  // token IS the credential; downstream services call this unauthenticated,
  // and an invalid token yields only { valid: false }.
  app.post('/api/tokens/verify', (req, res, next) => {
    void (async () => {
      res.json(await verifyProvidedToken(db, session, body(req).token, now()));
    })().catch(next);
  });

  app.get('/api/oauth/:provider/authorize', (req, res) => {
    const provider = req.params.provider as string;
    if (!isOAuthProvider(provider)) fail(404, 'Unknown OAuth provider');
    const orgSlug = typeof req.query.org_slug === 'string' ? req.query.org_slug.trim() : '';
    if (!orgSlug) fail(422, 'org_slug query parameter is required');
    const org = orgBySlug.get(orgSlug) as OrgRow | undefined;
    if (!org || org.status !== 'active') fail(404, 'Unknown organization');
    const redirect = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : null;
    // The callback hands a login code to this URL — only ever to an
    // origin the operator vouched for.
    if (redirect !== null && !isAllowedRedirect(redirect, redirectAllowlist, selfBaseUrl)) {
      fail(422, 'redirect_uri is not an allowed redirect target');
    }
    res.redirect(
      302,
      beginAuthorize(
        db,
        provider,
        { orgSlug, redirectUri: redirect, providerConfig: oauth[provider], selfBaseUrl, allowMockIdp },
        now(),
      ),
    );
  });

  app.get('/api/oauth/:provider/callback', (req, res, next) => {
    void (async () => {
      const provider = req.params.provider as string;
      if (!isOAuthProvider(provider)) fail(404, 'Unknown OAuth provider');

      const stateRow = consumeState(db, provider, req.query.state, now());
      if (!stateRow) fail(400, 'Invalid or expired OAuth state');
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (!code) fail(422, 'code is required');

      const org = stateRow.org_slug ? (orgBySlug.get(stateRow.org_slug) as OrgRow | undefined) : undefined;
      if (!org || org.status !== 'active') fail(400, 'Organization no longer available');

      const cfg = oauth[provider];
      // Defence in depth: authorize already refuses to mint a state for an
      // unconfigured provider when the mock is off, so this cannot normally be
      // reached — but the mock resolves an identity with no credential, and
      // that must never be one stale row away from issuing a session.
      if (!cfg && !allowMockIdp) fail(501, `OAuth provider "${provider}" is not configured`);
      const identity = cfg
        ? await fetchIdentity(provider, cfg, code, `${selfBaseUrl}/api/oauth/${provider}/callback`, doFetch)
        : mockIdentity(provider, org.slug);

      const user = await linkUser(db, org.id, identity, now(), !cfg || autoProvisionOrgs.includes(org.slug));
      // An account that may not log in with a password may not log in with a
      // provider either. `linkUser` returns the EXISTING row when the address
      // is already known, and that row may since have been disabled — by an
      // administrator, or by the erasure hook. Issuing here minted a token for
      // it and wrote `login_ok` on the trail; the token was dead on arrival
      // (the /api gate re-checks the status) but the redirect target was
      // handed one anyway, and the log said the sign-in worked.
      if (user.status !== 'active') {
        logEvent('login_fail', user.org_id, user.id, req, { via: `oauth:${provider}`, reason: 'account disabled' });
        fail(403, 'This account cannot sign in');
      }
      // The provider proved the first factor only. See `mintMfaTicket`. An
      // organization that requires a factor gets the ticket too, and the
      // person sets the factor up on the way in (`secondFactorGate`).
      const needsFactor = hasSecondFactor(user) || orgRequiresMfa(org);
      // A redirect carries a one-minute, single-use code, never the token or
      // the ticket themselves — see `mintLoginCode`. The target trades it in
      // at `POST /api/oauth/exchange`.
      if (stateRow.redirect_uri && isAllowedRedirect(stateRow.redirect_uri, redirectAllowlist, selfBaseUrl)) {
        const loginCode = mintLoginCode(db, user, needsFactor ? 'mfa' : 'session', now());
        const sep = stateRow.redirect_uri.includes('?') ? '&' : '?';
        res.redirect(302, `${stateRow.redirect_uri}${sep}login_code=${encodeURIComponent(loginCode)}`);
        return;
      }
      if (needsFactor) {
        res.json({ mfa_required: true, mfa_ticket: mintMfaTicket(session, user, now()) });
        return;
      }
      const token = issueSession(res, user);
      logEvent('login_ok', user.org_id, user.id, req, { via: `oauth:${provider}` });
      logEvent('token_issued', user.org_id, user.id, req);
      noteDevice(req, user, null);
      res.json({ token, user: mapUser(user) });
    })().catch(next);
  });

  /**
   * The other half of a redirected provider sign-in: `{login_code}` →
   * `{token, user}`, or `{mfa_required, mfa_ticket}` when the account still
   * owes a second factor. One exchange per code; the account must still be
   * the one the code was minted for (status, organization, `token_version`),
   * so a revocation in that minute kills the code too.
   */
  app.post('/api/oauth/exchange', (req, res, next) => {
    void (async () => {
      const spent = spendLoginCode(db, body(req).login_code, now());
      if (!spent) fail(401, 'Invalid or expired login code');
      const user = userById.get(spent.userId) as UserRow | undefined;
      const org = user ? (orgById.get(user.org_id) as OrgRow | undefined) : undefined;
      if (!user || !org || org.status !== 'active' || user.status !== 'active' || user.token_version !== spent.tokenVersion) {
        fail(401, 'Invalid or expired login code');
      }
      if (spent.kind === 'mfa' || hasSecondFactor(user) || orgRequiresMfa(org)) {
        res.json({ mfa_required: true, mfa_ticket: mintMfaTicket(session, user, now()) });
        return;
      }
      const token = issueSession(res, user);
      logEvent('login_ok', user.org_id, user.id, req, { via: 'oauth:login_code' });
      logEvent('token_issued', user.org_id, user.id, req);
      noteDevice(req, user, null);
      res.json({ token, user: mapUser(user) });
    })().catch(next);
  });

  /**
   * Who holds a permission — "the people who may approve in Procurement" —
   * for a module that has to tell them something waits (docs/NOTIFICATIONS-PLAN.md).
   * A machine token granted `directory` only: no person asks this, a module does, and PS-01
   * stays the one place that knows who may do what. Emails of ACTIVE accounts
   * only, with the same implication `tokens/verify` applies (`manage` ⊃ `edit`
   * ⊃ `view`, `module:*`, `platform:admin`). Nothing else about anyone.
   */
  app.get('/api/directory/holders', (req, res) => {
    const admission = admit(callers, req.headers['x-service-token'], 'directory');
    if (!admission.ok) fail(admission.status, admission.error);
    const orgSlug = typeof req.query.org_slug === 'string' ? req.query.org_slug : '';
    const permission = typeof req.query.permission === 'string' ? req.query.permission : '';
    if (!isPermission(permission)) fail(422, 'Validation failed', [{ field: 'permission', message: 'is not a permission' }]);
    const org = orgBySlug.get(orgSlug) as OrgRow | undefined;
    if (!org || org.status !== 'active') fail(404, 'Unknown organization');
    const users = db.prepare("SELECT * FROM users WHERE org_id = ? AND status = 'active' ORDER BY email").all(org.id) as UserRow[];
    const holders = users.filter((u) => holdsPermission(new Set<string>(userPermissions(db, u.id)), permission));
    // When someone's sessions were last ended here (password changed, signed
    // out everywhere): what a module opened for them before that is over too.
    const signedOut = holders.flatMap((u) => (u.signed_out_at === null ? [] : [[u.email, new Date(u.signed_out_at).toISOString()] as const]));
    res.json({ holders: holders.map((u) => u.email), signed_out: Object.fromEntries(signedOut) });
  });

  // ── Delegations (server/delegations.ts) ───────────────────────────
  // Issued, revoked and listed by the service granted `delegation` (MOD-18),
  // for its own delegations only. Verified like a session token: PUBLIC, the
  // presented token is the credential, and a bad one yields { valid: false }.
  const delegationCaller = (req: Request) => {
    const admission = admit(callers, req.headers['x-service-token'], 'delegation');
    if (!admission.ok) fail(admission.status, admission.error);
    return admission.caller;
  };
  const orgOf = (slug: unknown): OrgRow => {
    const org = typeof slug === 'string' ? (orgBySlug.get(slug) as OrgRow | undefined) : undefined;
    if (!org || org.status !== 'active') fail(404, 'Unknown organization');
    return org!;
  };
  const delegationFail = (err: unknown): never => {
    if (err instanceof DelegationError) fail(err.status, err.message, err.details);
    throw err;
  };

  app.post('/api/delegations', (req, res) => {
    const caller = delegationCaller(req);
    const b = body(req);
    const org = orgOf(b.org_slug);
    try {
      const issued = issueDelegation(db, session.secret, { orgId: org.id, email: b.email, modules: b.modules, label: b.label, caller: caller.id }, now());
      const user = db.prepare('SELECT id FROM users WHERE org_id = ? AND lower(email) = lower(?)').get(org.id, issued.delegation.email) as { id: number };
      logEvent('token_issued', org.id, user.id, req, { delegation: issued.delegation.id, caller: caller.id, modules: issued.delegation.modules });
      res.status(201).json(issued);
    } catch (err) {
      delegationFail(err);
    }
  });

  app.post('/api/delegations/:id/revoke', (req, res) => {
    const caller = delegationCaller(req);
    try {
      res.json({ delegation: revokeDelegation(db, String(req.params.id), caller.id, now()) });
    } catch (err) {
      delegationFail(err);
    }
  });

  app.get('/api/delegations', (req, res) => {
    const caller = delegationCaller(req);
    const org = orgOf(req.query.org_slug);
    res.json({ delegations: listDelegations(db, org.id, { caller: caller.id }) });
  });

  app.post('/api/delegations/verify', (req, res) => {
    const b = body(req);
    res.json(verifyDelegation(db, session.secret, b.token, b.module, now()));
  });

  // ── OAuth 2.1 for MCP addresses (server/authorization.ts) ─────────
  // Outside the /api gate: the app is not signed in here, the person is —
  // by cookie, on the consent page — and the token routes authenticate by
  // the code or token they carry.
  const resources = authorizationServer?.resources ?? [];
  const issuer = selfBaseUrl.replace(/\/$/, '');
  const resolveClient = createClientResolver(
    authorizationServer?.clientFetch ?? pinnedClientFetch(),
    { allowLoopback: authorizationServer?.allowLoopbackClients === true, now },
  );
  const asOff = (res: Response): boolean => {
    if (resources.length > 0) return false;
    res.status(404).json({ error: 'Not found' });
    return true;
  };
  /** The person signed in on this browser (PS-01's own cookie), if any. The decision route below checks the page itself. */
  const cookieUser = (req: Request): UserRow | null => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const claims = token ? liveToken(db, session, token, now()) : null;
    if (!claims) return null;
    const user = userById.get(claims.userId) as UserRow | undefined;
    const org = user ? (orgById.get(user.org_id) as OrgRow | undefined) : undefined;
    if (!user || user.status !== 'active' || user.token_version !== claims.tokenVersion || !org || org.status !== 'active') return null;
    return user;
  };
  /** Public metadata and token routes are called by apps from anywhere — never with our cookie. */
  const openCors = (req: Request, res: Response): boolean => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method !== 'OPTIONS') return false;
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version');
    res.status(204).end();
    return true;
  };
  const oauthFail = (res: Response, err: unknown): void => {
    if (!(err instanceof OAuthError)) throw err;
    res.setHeader('Cache-Control', 'no-store');
    res.status(err.status).json({ error: err.code, error_description: err.message });
  };

  app.all('/.well-known/oauth-authorization-server', (req, res) => {
    if (openCors(req, res) || asOff(res)) return;
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [OAUTH_SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  });

  app.get('/oauth/authorize.js', (_req, res) => {
    res.type('application/javascript').setHeader('Cache-Control', 'no-cache');
    res.send(PAGE_JS);
  });
  app.get('/oauth/authorize.css', (_req, res) => {
    res.type('text/css').setHeader('Cache-Control', 'no-cache');
    res.send(PAGE_CSS);
  });

  app.get('/oauth/authorize', (req, res, next) => {
    void (async () => {
      if (asOff(res)) return;
      res.setHeader('Content-Security-Policy', PAGE_CSP);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const verdict = await checkAuthorizeRequest(req.query as Record<string, unknown>, { resolveClient, resources, issuer });
      const reader = await readerOf(req);
      if (!verdict.ok) {
        if ('redirect' in verdict) return void res.redirect(303, verdict.redirect);
        return void res.status(400).type('html').send(errorPage(reader, verdict.show));
      }
      const user = cookieUser(req);
      if (!user) {
        // One organization on this stack: no need to make the person type its slug.
        const orgs = db.prepare("SELECT slug FROM organizations WHERE status = 'active' LIMIT 2").all() as { slug: string }[];
        return void res.type('html').send(signInPage(reader, verdict.request, orgs.length === 1 ? orgs[0]!.slug : null));
      }
      res.type('html').send(consentPage(reader, verdict.request, user.email, signRequest(session.secret, verdict.request, user.id, now())));
    })().catch(next);
  });

  app.post('/oauth/authorize/decision', (req, res, next) => {
    void (async () => {
      if (asOff(res)) return;
      res.setHeader('Cache-Control', 'no-store');
      // The page shows these as they come: it is the reader's language already.
      const reader = await readerOf(req);
      // Only the consent page itself may agree: a cross-site form cannot set
      // the JSON content type without a preflight, and its Origin would differ.
      if (req.headers.origin !== new URL(issuer).origin) return void res.status(403).json({ error: reader.t('Please decide on the page itself.') });
      const user = cookieUser(req);
      if (!user) return void res.status(401).json({ error: reader.t('You are no longer signed in. Please start again in the app.') });
      const request = openRequest(session.secret, body(req).ticket, user.id, now());
      if (!request) return void res.status(400).json({ error: reader.t('This request has expired. Please start again in the app.') });
      if (body(req).approve !== true) {
        return void res.json({ redirect_to: errorRedirect(request.redirect_uri, issuer, 'access_denied', 'The person declined', request.state) });
      }
      const { grant, redirect } = approve(db, session.secret, request, user, issuer, now());
      logEvent('token_issued', user.org_id, user.id, req, { oauth_grant: grant.id, client_id: grant.client_id, resource: grant.resource });
      res.json({ redirect_to: redirect });
    })().catch(next);
  });

  const formOrJson = express.urlencoded({ extended: false, limit: '16kb' });
  app.all('/oauth/token', formOrJson, (req, res) => {
    if (openCors(req, res) || asOff(res)) return;
    if (req.method !== 'POST') return void res.status(405).json({ error: 'invalid_request', error_description: 'POST only' });
    res.setHeader('Cache-Control', 'no-store');
    const b = body(req);
    try {
      if (b.grant_type === 'authorization_code') return void res.json(exchangeCode(db, session.secret, b, now()));
      if (b.grant_type === 'refresh_token') return void res.json(refreshTokens(db, session.secret, b, now()));
      throw new OAuthError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
    } catch (err) {
      oauthFail(res, err);
    }
  });

  app.all('/oauth/revoke', formOrJson, (req, res) => {
    if (openCors(req, res) || asOff(res)) return;
    if (req.method !== 'POST') return void res.status(405).json({ error: 'invalid_request' });
    revokeToken(db, session.secret, body(req).token, now());
    res.status(200).json({});
  });

  /** PUBLIC like `tokens/verify`: the token is the credential, and the answer is about it alone. */
  app.post('/api/oauth/tokens/verify', (req, res) => {
    const b = body(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json(verifyAccessToken(db, session.secret, b.token, b.resource, now()));
  });

  // "Meine KI-Apps" in the module that holds the MCP address: a machine
  // granted `grants` lists a person's connections and ends one. The module
  // decides who may see whose; PS-01 keeps them to one organization.
  const grantsCaller = (req: Request) => {
    const admission = admit(callers, req.headers['x-service-token'], 'grants');
    if (!admission.ok) fail(admission.status, admission.error);
    return admission.caller;
  };
  app.get('/api/oauth/grants', (req, res) => {
    grantsCaller(req);
    const org = orgOf(req.query.org_slug);
    const one = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
    res.json({ grants: listGrants(db, org.id, { email: one(req.query.email), resource: one(req.query.resource), includeRevoked: req.query.include_revoked === '1' }) });
  });
  app.post('/api/oauth/grants/:id/revoke', (req, res) => {
    const caller = grantsCaller(req);
    const b = body(req);
    const org = orgOf(b.org_slug);
    const by = typeof b.by === 'string' && b.by !== '' ? `${b.by} via ${caller.id}` : caller.id;
    try {
      const grant = revokeGrant(db, org.id, String(req.params.id), by, typeof b.email === 'string' && b.email !== '' ? b.email : undefined, now());
      res.json({ grant });
    } catch (err) {
      if (err instanceof OAuthError) fail(404, err.message);
      throw err;
    }
  });

  /**
   * The same answer for the operator's token (scope `export`), which is how
   * deploy/export-subject.mjs asks every service of a stack: no person is
   * signed in then. The organization is named, as on every machine route.
   */
  app.get('/api/export', (req, res, next) => {
    if (req.headers['x-service-token'] === undefined) return next();
    const admission = admit(callers, req.headers['x-service-token'], 'export');
    if (!admission.ok) fail(admission.status, admission.error);
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, orgOf(req.query.org_slug).id, subject, nowIso(now())));
  });

  // ── Authentication gate (session cookie or Bearer) ─────────────────
  app.use('/api', (req, res, next) => {
    void (async () => {
      const bearer = parseBearer(req.headers.authorization);

      // Bearer API key → machine principal carrying the key's scopes
      // (an unscoped key keeps the historical full-permission behaviour).
      // Verifying one costs a scrypt, hence the await: on the threadpool it
      // does not stall every other request in flight.
      if (bearer && bearer.startsWith('psk_')) {
        const key = await verifyApiKey(db, bearer, now());
        if (key !== null) {
          res.locals.principal = {
            kind: 'api_key',
            keyPrefix: key.prefix,
            orgId: key.orgId,
            userId: null,
            permissions: new Set<Permission>(key.scopes ?? PERMISSIONS),
          } satisfies Principal;
          next();
          return;
        }
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }

      // Otherwise a session token from the cookie or a Bearer header.
      const token = bearer ?? sessionCookieOf(req);
      const claims = token ? liveToken(db, session, token, now()) : null;
      if (claims) {
        const user = userById.get(claims.userId) as UserRow | undefined;
        if (
          user &&
          user.status === 'active' &&
          user.token_version === claims.tokenVersion &&
          user.org_id === claims.orgId
        ) {
          res.locals.userRow = user;
          res.locals.principal = {
            kind: 'user',
            orgId: user.org_id,
            userId: user.id,
            permissions: new Set<Permission>(userPermissions(db, user.id)),
          } satisfies Principal;
          next();
          return;
        }
      }
      res.status(401).json({ error: 'Authentication required' });
    })().catch(next);
  });

  // ── Identity ───────────────────────────────────────────────────────
  app.get('/api/me', (_req, res) => {
    const p = principalOf(res);
    if (p.kind === 'api_key') {
      res.json({ user: null, roles: [], permissions: [...p.permissions].sort() });
      return;
    }
    const user = userRowOf(res);
    res.json({
      user: mapUser(user),
      organization: mapOrg(orgById.get(user.org_id) as OrgRow),
      roles: userRoles(db, user.id),
      permissions: userPermissions(db, user.id),
    });
  });

  /**
   * End what a person has open: sessions here, in every module that asks
   * (`signed_out_at`, through the directory), and the AI apps connected to
   * their account. Whoever stole a session could have connected one, and it
   * would have gone on reading for months after the password was changed.
   * Machine keys (`psk_…`) are not theirs but the company's, and stay.
   * Returns how many apps were disconnected.
   */
  const endEverything = (res: Response, userId: number): number => {
    db.prepare('UPDATE users SET token_version = token_version + 1, signed_out_at = ? WHERE id = ?').run(now(), userId);
    const p = principalOf(res);
    const by = p.userId === null ? 'ps-01:api-key' : ((userById.get(p.userId) as UserRow | undefined)?.email ?? 'ps-01');
    return revokeGrantsOf(db, userId, by, now());
  };

  /**
   * The organization must keep someone who can administer it: nobody could
   * ever grant that again from inside.
   */
  const requireAnotherOwner = (leaving: UserRow): void => {
    if (leaving.status !== 'active' || !userPermissions(db, leaving.id).includes('org:write')) return;
    const { n } = db
      .prepare(
        `SELECT COUNT(DISTINCT u.id) AS n FROM users u
         JOIN user_roles ur ON ur.user_id = u.id
         JOIN role_permissions rp ON rp.role_id = ur.role_id
         WHERE u.org_id = ? AND u.id <> ? AND u.status = 'active' AND rp.permission = 'org:write'`,
      )
      .get(leaving.org_id, leaving.id) as { n: number };
    if (n === 0) fail(409, 'This is the last account that can administer the organization');
  };

  /**
   * The current password, asked for again. Counted like a sign-in, but apart
   * from it: whoever holds a stolen session must not find the password out by
   * trying, nor slow the owner's own sign-in down.
   */
  const passwordHolds = async (res: Response, user: UserRow, value: unknown): Promise<boolean> => {
    const org = orgById.get(user.org_id) as OrgRow;
    const lane = `${user.email}\n#current-password`;
    const release = attempts.enter(org.slug, lane, 'settings');
    if (!release) return tooMany(res, 'The password is already being checked', 1_000);
    try {
      const waited = delayFor(failureCount(db, org.slug, lane, throttle, now()), throttle);
      if (waited > 0) await sleep(waited);
      const ok = await verifyPassword(typeof value === 'string' ? value : '', user.password_hash);
      if (ok) clearFailures(db, org.slug, lane);
      else recordFailure(db, org.slug, lane, throttle, now());
      return ok;
    } finally {
      release();
    }
  };

  /**
   * Revoke every session of a user — the "I lost my laptop" button.
   *
   * Sessions are stateless HMAC tokens, so there is nothing to delete: what
   * invalidates them is `token_version`, and until now only a password change
   * bumped it. Someone who suspects a stolen token but has no reason to change
   * their password had no way to act on it, and an administrator had none at
   * all short of resetting the account's password.
   *
   * The caller's own new session is issued in the same response, so revoking
   * does not log you out of the browser you are asking from.
   */
  const revokeSessions = (req: Request, res: Response, target: UserRow): void => {
    const apps = endEverything(res, target.id);
    logEvent('sessions_revoked', target.org_id, target.id, req, { apps });
    const fresh = userById.get(target.id) as UserRow;
    const p = principalOf(res);
    const isSelf = p.kind === 'user' && p.userId === target.id;
    if (!isSelf) securityNotify({ kind: 'sessions-revoked', email: target.email, detail: null, key: `${target.id}:${now()}` });
    res.json({ revoked: true, token: isSelf ? issueSession(res, fresh) : null });
  };

  app.post('/api/me/sessions/revoke', (req, res) => {
    const p = principalOf(res);
    if (p.kind !== 'user') fail(403, 'An API key has no sessions to revoke');
    revokeSessions(req, res, userRowOf(res));
  });

  // ── Two-factor: the person's own ───────────────────────────────────
  // Every change to your own factor asks for the password again: a stolen
  // session must not be able to enrol the thief's phone (which locks the
  // owner out) or switch the factor off (which undoes it). See server/mfa.ts.
  const selfMfa = (res: Response): UserMfaRow => {
    const p = principalOf(res);
    if (p.kind !== 'user') fail(403, 'An API key has no second factor');
    return userById.get(p.userId) as UserMfaRow;
  };

  const requirePassword = async (req: Request, user: UserMfaRow, value: unknown): Promise<void> => {
    if (!(await passwordHolds(req.res!, user, value))) {
      logEvent('password_change_denied', user.org_id, user.id, req, { during: 'mfa' });
      fail(422, 'Validation failed', [{ field: 'current_password', message: 'is incorrect' }]);
    }
  };

  /** The factor itself, or a recovery code — whoever turns it off must hold one of them. */
  const requireFactor = (req: Request, user: UserMfaRow, otp: unknown): void => {
    const verdict = checkFactor(db, user, otp, now());
    if (!consumeFactor(db, user, verdict, now())) {
      logEvent('mfa_failed', user.org_id, user.id, req, { during: 'settings' });
      fail(422, 'Validation failed', [{ field: 'otp', message: 'is invalid' }]);
    }
  };

  app.get('/api/me/mfa', (_req, res) => {
    const user = selfMfa(res);
    res.json({
      totp_enabled: hasSecondFactor(user),
      enabled_at: user.totp_enabled_at,
      recovery_codes_left: hasSecondFactor(user) ? recoveryCodesLeft(db, user.id) : 0,
    });
  });

  app.post('/api/me/mfa/totp/setup', (req, res, next) => {
    void (async () => {
      const user = selfMfa(res);
      if (hasSecondFactor(user)) fail(409, 'A second factor is already set up; turn it off first');
      await requirePassword(req, user, body(req).current_password);
      const secret = newTotpSecret();
      db.prepare('UPDATE users SET totp_pending_secret = ?, totp_pending_at = ? WHERE id = ?').run(
        secret,
        nowIso(now()),
        user.id,
      );
      const org = orgById.get(user.org_id) as OrgRow;
      res.json({ secret, otpauth_uri: otpauthUri(secret, org.name, user.email), expires_in_s: PENDING_TTL_MS / 1000 });
    })().catch(next);
  });

  app.post('/api/me/mfa/totp/confirm', (req, res) => {
    const user = selfMfa(res);
    if (hasSecondFactor(user)) fail(409, 'A second factor is already set up');
    if (!user.totp_pending_secret || !user.totp_pending_at) fail(409, 'Start the setup first');
    if (now() - Date.parse(user.totp_pending_at) > PENDING_TTL_MS) fail(409, 'The setup expired; start it again');
    const otp = body(req).otp;
    const step =
      typeof otp === 'string' ? matchStep(base32Decode(user.totp_pending_secret), otp.replace(/\s/g, ''), now()) : null;
    if (step === null) fail(422, 'Validation failed', [{ field: 'otp', message: 'is invalid' }]);
    // Switching the factor on also signs out every other session: one taken
    // before today was taken without it, and should not outlive the change.
    db.prepare(
      `UPDATE users SET totp_secret = totp_pending_secret, totp_enabled_at = ?, totp_last_step = ?,
                        totp_pending_secret = NULL, totp_pending_at = NULL, token_version = token_version + 1
       WHERE id = ?`,
    ).run(nowIso(now()), step, user.id);
    const codes = renewRecoveryCodes(db, user.id, now());
    logEvent('mfa_enabled', user.org_id, user.id, req);
    const fresh = userById.get(user.id) as UserRow;
    res.json({ totp_enabled: true, recovery_codes: codes, token: issueSession(res, fresh) });
  });

  app.post('/api/me/mfa/totp/disable', (req, res, next) => {
    void (async () => {
      const user = selfMfa(res);
      if (!hasSecondFactor(user)) fail(409, 'No second factor is set up');
      const b = body(req);
      await requirePassword(req, user, b.current_password);
      requireFactor(req, user, b.otp);
      const org = orgById.get(user.org_id) as OrgRow;
      // Under a "required" policy the factor can be replaced, not removed:
      // turning it off would only lock this person out at their next sign-in.
      if (orgRequiresMfa(org)) fail(409, 'Your organization requires two-factor sign-in; set up a new one instead');
      clearSecondFactor(db, user.id);
    // And the devices they signed in from (server/security-notify.ts).
    db.prepare('DELETE FROM known_devices WHERE user_id = ?').run(user.id);
      logEvent('mfa_disabled', user.org_id, user.id, req);
      securityNotify({ kind: 'mfa-disabled', email: user.email, detail: null, key: `${user.id}:${now()}` });
      res.json({ totp_enabled: false });
    })().catch(next);
  });

  app.post('/api/me/mfa/recovery-codes', (req, res, next) => {
    void (async () => {
      const user = selfMfa(res);
      if (!hasSecondFactor(user)) fail(409, 'No second factor is set up');
      const b = body(req);
      await requirePassword(req, user, b.current_password);
      requireFactor(req, user, b.otp);
      const codes = renewRecoveryCodes(db, user.id, now());
      logEvent('recovery_codes_renewed', user.org_id, user.id, req);
      res.json({ recovery_codes: codes });
    })().catch(next);
  });

  /**
   * "I lost my phone and my recovery codes." An administrator removes the
   * factor; the person signs in with the password and sets it up again.
   * Capped like the password reset (`requireNotAbove`): removing someone's
   * factor is half of taking their account over. Not for yourself — that
   * path skips the password and the code, which is precisely what
   * `/api/me/mfa/totp/disable` exists to demand.
   */
  app.post('/api/users/:id/mfa/reset', (req, res) => {
    require(res, 'user:write');
    const user = requireUserInOrg(res, idParam(req));
    const p = principalOf(res);
    if (p.kind === 'user' && p.userId === user.id) {
      fail(403, 'Turn your own second factor off in your account settings');
    }
    requireNotAbove(res, user);
    const had = hasSecondFactor(user);
    clearSecondFactor(db, user.id);
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(user.id);
    logEvent('mfa_reset', user.org_id, user.id, req, { had_factor: had });
    securityNotify({ kind: 'mfa-reset', email: user.email, detail: null, key: `${user.id}:${now()}` });
    res.json({ user: mapUser(userById.get(user.id) as UserRow) });
  });

  app.post('/api/users/:id/sessions/revoke', (req, res) => {
    require(res, 'user:write');
    revokeSessions(req, res, requireUserInOrg(res, idParam(req)));
  });

  /**
   * Subject access / portability: everything this service holds about one
   * person, by email. See server/export.ts for what is included and what is
   * deliberately not.
   */
  app.get('/api/export', (req, res) => {
    // `user:write`, not `user:read`: every role down to viewer holds the read
    // permission because it is the directory, and this is not directory data —
    // it copies out auth events with IP addresses. Disclosing someone's record
    // is an administrative act.
    require(res, 'user:write');
    const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
    if (!subject) fail(422, 'subject query parameter is required');
    res.json(exportSubject(db, principalOf(res).orgId, subject, nowIso(now())));
  });

  app.get('/api/permissions', (_req, res) => {
    // Module permissions are a grammar, not a list — PS-01 knows no module by
    // name — so the catalogue describes their shape instead of enumerating them.
    res.json({
      permissions: PERMISSIONS,
      module_permissions: { pattern: 'module:<slug|*>:<level>', levels: MODULE_ACCESS_LEVELS },
    });
  });

  // ── Organizations (tenant-scoped) ──────────────────────────────────
  app.get('/api/orgs', (_req, res) => {
    require(res, 'org:read');
    const org = orgById.get(principalOf(res).orgId) as OrgRow;
    res.json({ organizations: [mapOrg(org)] });
  });

  /**
   * The organization's sign-in policy. `user:write`, not `org:write`: it is
   * the administrator's decision who may sign in how, and an Administrator
   * deliberately lacks `org:write`. Switching it on locks nobody out — each
   * person sets up the factor at their next sign-in (`secondFactorGate`) —
   * but it does end every session that was opened without one.
   */
  app.patch('/api/orgs/current', (req, res) => {
    require(res, 'user:write');
    const b = body(req);
    if (typeof b.mfa_required !== 'boolean') {
      fail(422, 'Validation failed', [{ field: 'mfa_required', message: 'must be a boolean' }]);
    }
    const p = principalOf(res);
    const before = orgById.get(p.orgId) as OrgRow;
    db.transaction(() => {
      db.prepare('UPDATE organizations SET mfa_required = ? WHERE id = ?').run(b.mfa_required ? 1 : 0, p.orgId);
      if (b.mfa_required && !orgRequiresMfa(before)) {
        db.prepare(
          'UPDATE users SET token_version = token_version + 1 WHERE org_id = ? AND totp_enabled_at IS NULL AND id IS NOT ?',
        ).run(p.orgId, p.userId);
      }
    })();
    logEvent('mfa_policy_changed', p.orgId, p.userId, req, { mfa_required: b.mfa_required });
    res.json({ organization: mapOrg(orgById.get(p.orgId) as OrgRow) });
  });

  app.post('/api/orgs', (req, res, next) => {
    void (async () => {
    require(res, 'org:write');
    const b = body(req);
    const slug = reqText(b, 'slug', 64).toLowerCase();
    const name = reqText(b, 'name', 200);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      fail(422, 'Validation failed', [{ field: 'slug', message: 'must be lowercase alphanumeric/dashes' }]);
    }
    if (orgBySlug.get(slug)) fail(409, 'An organization with that slug already exists');

    /**
     * An organization with no user is a dead end: `POST /api/users` always
     * creates into the CALLER's org, and login needs a user inside the new
     * one — so nothing could ever enter an org created bare. An `owner` block
     * is therefore how a usable org is provisioned. It stays optional for the
     * caller who really does want an empty shell (a migration filling users in
     * by another route), and that case now says so out loud in the response.
     */
    let owner: { email: string; name: string; password: string } | null = null;
    if (b.owner !== undefined && b.owner !== null) {
      if (typeof b.owner !== 'object') {
        fail(422, 'Validation failed', [{ field: 'owner', message: 'must be an object' }]);
      }
      const o = b.owner as Record<string, unknown>;
      const password = typeof o.password === 'string' ? o.password : '';
      if (password.length < MIN_PASSWORD_LENGTH) {
        fail(422, 'Validation failed', [
          { field: 'owner.password', message: `must be at least ${MIN_PASSWORD_LENGTH} characters` },
        ]);
      }
      owner = { email: reqEmail(o, 'email'), name: reqText(o, 'name', 200), password };
    }

    // Hashed up front: the insert below runs inside a better-sqlite3
    // transaction, which is synchronous and cannot contain an await.
    const ownerHash = owner ? await hashPassword(owner.password) : null;

    const created = db.transaction((): { org: OrgRow; user: UserRow | null } => {
      const at = nowIso(now());
      const info = db
        .prepare(`INSERT INTO organizations (slug, name, status, created_at) VALUES (?, ?, 'active', ?)`)
        .run(slug, name, at);
      const org = orgById.get(info.lastInsertRowid) as OrgRow;
      if (!owner || ownerHash === null) return { org, user: null };

      const userInfo = db
        .prepare(`INSERT INTO users (org_id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(org.id, owner.email, owner.name, ownerHash, at);
      const role = db.prepare('SELECT id FROM roles WHERE key = ? AND org_id IS NULL').get('owner') as
        | { id: number }
        | undefined;
      if (!role) fail(500, 'The system "owner" role is missing — the database was not seeded');
      db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, created_at) VALUES (?, ?, ?)').run(
        Number(userInfo.lastInsertRowid),
        role.id,
        at,
      );
      return { org, user: userById.get(userInfo.lastInsertRowid) as UserRow };
    })();

    res.status(201).json({
      organization: mapOrg(created.org),
      owner: created.user ? mapUser(created.user) : null,
      ...(created.user
        ? {}
        : { warning: 'Created with no user: nobody can log into this organization until one exists.' }),
    });
    })().catch(next);
  });

  // ── Users (always scoped to the caller's org) ──────────────────────
  const requireUserInOrg = (res: Response, id: number | null): UserRow => {
    const user = id ? (userById.get(id) as UserRow | undefined) : undefined;
    if (!user || user.org_id !== principalOf(res).orgId) fail(404, 'User not found');
    return user;
  };

  // Paged: an organization's people grow with it, and a directory of
  // thousands sent whole on every admin-page load is the slow path.
  app.get('/api/users', (req, res) => {
    require(res, 'user:read');
    const { limit, offset } = pageParams(req.query as Record<string, unknown>);
    const orgId = principalOf(res).orgId;
    const rows = db
      .prepare('SELECT * FROM users WHERE org_id = ? ORDER BY created_at, id LIMIT ? OFFSET ?')
      .all(orgId, limit, offset) as UserRow[];
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id = ?').get(orgId) as { n: number };
    res.json({ users: rows.map(mapUser), total: n, limit, offset });
  });

  app.post('/api/users', (req, res, next) => {
    void (async () => {
    require(res, 'user:write');
    const orgId = principalOf(res).orgId;
    const b = body(req);
    const email = reqEmail(b);
    const name = reqText(b, 'name', 200);
    const password = typeof b.password === 'string' ? b.password : '';
    if (password.length < MIN_PASSWORD_LENGTH) {
      fail(422, 'Validation failed', [
        { field: 'password', message: `must be at least ${MIN_PASSWORD_LENGTH} characters` },
      ]);
    }
    if (userByOrgEmail.get(orgId, email)) {
      fail(422, 'Validation failed', [{ field: 'email', message: 'already in use' }]);
    }
    const roleKeys = Array.isArray(b.role_keys) ? (b.role_keys as unknown[]) : ['member'];

    // Resolve the roles BEFORE anything is written, so the cap below sees what
    // the caller actually asked for — and so an unknown key is a 422 rather
    // than an exception thrown halfway through a transaction.
    //
    // CREATING A USER IS A WAY OF GRANTING. Whoever holds these roles holds
    // their permissions, and the caller chose the password, so "create a user
    // with role X" hands over exactly what "assign role X" does — to an account
    // the caller can log into. Without this cap an Administrator, who
    // deliberately lacks `org:write`, could create an Owner and sign in as it:
    // the same escalation `requireGrantable` closes on /api/users/:id/roles,
    // /api/roles and /api/api-keys, through the one door that had no lock.
    const roleIds: number[] = [];
    for (const key of roleKeys) {
      if (typeof key !== 'string') continue;
      const role = db
        .prepare('SELECT id FROM roles WHERE key = ? AND (org_id IS NULL OR org_id = ?)')
        .get(key, orgId) as { id: number } | undefined;
      if (!role) fail(422, 'Validation failed', [{ field: 'role_keys', message: `unknown role "${key}"` }]);
      roleIds.push(role.id);
    }
    requireGrantable(res, roleIds.flatMap((roleId) => rolePermissions(db, roleId)));

    // Hashed before the (synchronous) transaction opens — see POST /api/orgs.
    const passwordHash = await hashPassword(password);

    const created = db.transaction((): UserRow => {
      const info = db
        .prepare(
          `INSERT INTO users (org_id, email, name, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(orgId, email, name, passwordHash, nowIso(now()));
      const userId = Number(info.lastInsertRowid);
      for (const roleId of roleIds) {
        db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, created_at) VALUES (?, ?, ?)').run(
          userId,
          roleId,
          nowIso(now()),
        );
      }
      logEvent('user_created', orgId, userId, req, { roles: roleKeys.filter((k) => typeof k === 'string') });
      return userById.get(userId) as UserRow;
    })();

    res.status(201).json({ user: mapUser(created), roles: userRoles(db, created.id) });
    })().catch(next);
  });

  app.get('/api/users/:id', (req, res) => {
    require(res, 'user:read');
    const user = requireUserInOrg(res, idParam(req));
    res.json({ user: mapUser(user), roles: userRoles(db, user.id) });
  });

  app.patch('/api/users/:id', (req, res) => {
    require(res, 'user:write');
    const user = requireUserInOrg(res, idParam(req));
    const b = body(req);
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : user.name;
    let status = user.status;
    if (typeof b.status === 'string') {
      if (b.status !== 'active' && b.status !== 'disabled') {
        fail(422, 'Validation failed', [{ field: 'status', message: 'must be active or disabled' }]);
      }
      // Renaming hands over nothing and stays open to any `user:write` holder.
      // Changing the status locks an account out of its own organization, so it
      // is capped like the reset path is — see `requireNotAbove`.
      if (b.status !== user.status) requireNotAbove(res, user);
      if (b.status === 'disabled') requireAnotherOwner(user);
      status = b.status;
    }
    db.transaction(() => {
      db.prepare('UPDATE users SET name = ?, status = ? WHERE id = ?').run(name, status, user.id);
      // Enabling the account again must not bring back the sessions it was disabled over.
      if (status !== user.status) {
        if (status === 'disabled') endEverything(res, user.id);
        logEvent('user_status_changed', user.org_id, user.id, req, { from: user.status, to: status });
      }
      // In the same transaction: a disabled account whose event was never written is the case to avoid.
      if (recordLeavers && user.status === 'active' && status === 'disabled') {
        recordLeaver(db, { orgSlug: (orgById.get(user.org_id) as OrgRow).slug, email: user.email, reason: 'disabled', at: nowIso(now()) });
      }
    })();
    res.json({ user: mapUser(userById.get(user.id) as UserRow) });
  });

  app.post('/api/users/:id/password', (req, res, next) => {
    void (async () => {
    const p = principalOf(res);
    const id = idParam(req);
    const isSelf = p.userId !== null && p.userId === id;
    if (!isSelf) require(res, 'user:write');
    const user = requireUserInOrg(res, id);
    const b = body(req);
    // Changing your OWN password proves you still know the old one, so a
    // stolen session token cannot be turned into permanent account takeover.
    // An administrator resetting SOMEONE ELSE's password does not know it and
    // is authorized by `user:write` instead — that is the reset path.
    if (isSelf) {
      if (!(await passwordHolds(res, user, b.current_password))) {
        logEvent('password_change_denied', user.org_id, user.id, req);
        fail(422, 'Validation failed', [{ field: 'current_password', message: 'is incorrect' }]);
      }
    } else {
      // The reset path chooses a password the caller knows, so it is a takeover
      // of whatever the target can do. See `requireNotAbove`.
      requireNotAbove(res, user);
    }
    const newPassword = typeof b.new_password === 'string' ? b.new_password : '';
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      fail(422, 'Validation failed', [
        { field: 'new_password', message: `must be at least ${MIN_PASSWORD_LENGTH} characters` },
      ]);
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(newPassword), user.id);
    const apps = endEverything(res, user.id);
    logEvent('password_changed', user.org_id, user.id, req, { apps });
    securityNotify({ kind: isSelf ? 'password-changed' : 'password-reset', email: user.email, detail: null, key: `${user.id}:${now()}` });
    res.json({ ok: true });
    })().catch(next);
  });

  // GDPR erasure hook: anonymize the user's PII in place while keeping the row
  // and id (so downstream audit trails and records stay referentially intact),
  // scramble the password, bump token_version to kill any live sessions, and
  // disable the account so it can never log in again.
  app.post('/api/users/:id/erase', (req, res, next) => {
    void (async () => {
    require(res, 'user:write');
    const id = idParam(req);
    const user = requireUserInOrg(res, id);
    // Erasure disables the account permanently. See `requireNotAbove`.
    requireNotAbove(res, user);
    requireAnotherOwner(user);
    db.prepare(
      `UPDATE users
         SET email = ?, name = 'Erased User', password_hash = ?,
             status = 'disabled'
       WHERE id = ?`,
    ).run(`erased+${user.id}@invalid.example`, await hashPassword(randomBytes(24).toString('hex')), user.id);
    // The address as it was (read before the overwrite) goes to the outbox, and leaves it once PS-02 has it.
    if (recordLeavers) recordLeaver(db, { orgSlug: (orgById.get(user.org_id) as OrgRow).slug, email: user.email, reason: 'erased', at: nowIso(now()) });
    endEverything(res, user.id);
    db.prepare('DELETE FROM login_places WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM known_devices WHERE user_id = ?').run(user.id);
    // A mistyped password leaves the address and the IP in the sign-in log,
    // beside the user's id: enough to put a name back on the erased row. What
    // happened and when stays.
    db.prepare(
      `UPDATE auth_events SET ip = NULL, meta = json_remove(meta, '$.email')
        WHERE user_id = ? OR (user_id IS NULL AND org_id = ? AND json_extract(meta, '$.email') = ?)`,
    ).run(user.id, user.org_id, user.email);
    // The factor and its recovery codes go too: nothing should be left that
    // could ever complete a sign-in to this row.
    clearSecondFactor(db, user.id);
    /**
     * The machine credentials go with the person.
     *
     * Everything above ends a SESSION: the password is scrambled,
     * `token_version` is bumped, the account is disabled. An API key is none of
     * those — it is verified against its own hash, checked only for
     * `revoked_at IS NULL`, and carries the permissions its creator held when
     * it was minted, `platform:admin` included. So an erased administrator's
     * key kept working with their authority after the account was gone, which
     * is not what this route says it does, and not what the PII map promises.
     *
     * Only erasure does this. A DISABLED account is a reversible suspension and
     * a service account should not die mid-pipeline because an operator was
     * suspended for a week; revoking one of those is an explicit DELETE, and
     * `created_by` on the key list says which.
     */
    const revoked = db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL')
      .run(nowIso(now()), user.id).changes;
    logEvent('user_erased', user.org_id, user.id, req, { api_keys_revoked: revoked });
    res.json({ erased: true, api_keys_revoked: revoked, user: mapUser(userById.get(user.id) as UserRow) });
    })().catch(next);
  });

  // ── Roles & permissions ────────────────────────────────────────────
  app.get('/api/roles', (_req, res) => {
    require(res, 'role:read');
    res.json({ roles: listRoles(db, principalOf(res).orgId) });
  });

  app.post('/api/roles', (req, res) => {
    require(res, 'role:write');
    const orgId = principalOf(res).orgId;
    const b = body(req);
    const key = reqText(b, 'key', 64).toLowerCase();
    const name = reqText(b, 'name', 200);
    const perms = Array.isArray(b.permissions) ? (b.permissions as unknown[]) : [];
    const clean: Permission[] = [];
    for (const perm of perms) {
      if (typeof perm !== 'string' || !isPermission(perm)) {
        fail(422, 'Validation failed', [{ field: 'permissions', message: `unknown permission "${String(perm)}"` }]);
      }
      clean.push(perm as Permission);
    }
    requireGrantable(res, clean);
    if (db.prepare('SELECT 1 FROM roles WHERE org_id = ? AND key = ?').get(orgId, key)) {
      fail(409, 'A role with that key already exists');
    }
    const roleId = db.transaction((): number => {
      const info = db
        .prepare(`INSERT INTO roles (org_id, key, name, is_system, created_at) VALUES (?, ?, ?, 0, ?)`)
        .run(orgId, key, name, nowIso(now()));
      const id = Number(info.lastInsertRowid);
      for (const perm of clean) {
        db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, ?)').run(id, perm);
      }
      logEvent('role_created', orgId, principalOf(res).userId, req, { role: key, permissions: clean });
      return id;
    })();
    const roles = listRoles(db, orgId);
    res.status(201).json({ role: roles.find((r) => r.id === roleId) });
  });

  const roleKey = (id: number): string => (db.prepare('SELECT key FROM roles WHERE id = ?').get(id) as { key: string } | undefined)?.key ?? String(id);

  app.post('/api/users/:id/roles', (req, res) => {
    require(res, 'role:write');
    const user = requireUserInOrg(res, idParam(req));
    const roleId = Number(body(req).role_id);
    if (!Number.isInteger(roleId)) {
      fail(422, 'Validation failed', [{ field: 'role_id', message: 'is required' }]);
    }
    if (!roleForOrg(db, roleId, principalOf(res).orgId)) fail(404, 'Role not found');
    // Assigning a role hands its permissions to the target — including, when
    // the target is the caller, to the caller.
    requireGrantable(res, rolePermissions(db, roleId));
    db.transaction(() => {
      const { changes } = db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, created_at) VALUES (?, ?, ?)').run(user.id, roleId, nowIso(now()));
      if (changes > 0) logEvent('role_granted', user.org_id, user.id, req, { role: roleKey(roleId) });
    })();
    res.json({ roles: userRoles(db, user.id) });
  });

  app.delete('/api/users/:id/roles/:roleId', (req, res) => {
    require(res, 'role:write');
    const user = requireUserInOrg(res, idParam(req));
    const roleId = idParam(req, 'roleId');
    if (roleId === null) fail(404, 'Role not found');
    // Stripping the Owner role is the "remove the one account that could stop
    // me" half of the escalation `requireNotAbove` exists for — same cap as
    // disable and erase.
    requireNotAbove(res, user);
    const heldOrgWrite = userPermissions(db, user.id).includes('org:write');
    db.transaction(() => {
      const { changes } = db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(user.id, roleId);
      if (changes > 0) logEvent('role_revoked', user.org_id, user.id, req, { role: roleKey(roleId) });
      // Nobody left who can administer the organization means nobody can ever
      // grant that again from inside it: refuse rather than orphan the tenant.
      if (!heldOrgWrite) return;
      const remaining = db
        .prepare(
          `SELECT COUNT(DISTINCT u.id) AS n FROM users u
           JOIN user_roles ur ON ur.user_id = u.id
           JOIN role_permissions rp ON rp.role_id = ur.role_id
           WHERE u.org_id = ? AND u.status = 'active' AND rp.permission = 'org:write'`,
        )
        .get(user.org_id) as { n: number };
      if (remaining.n === 0) fail(409, 'Cannot remove the last holder of org:write');
    })();
    res.json({ roles: userRoles(db, user.id) });
  });

  // ── API keys ───────────────────────────────────────────────────────
  app.get('/api/api-keys', (_req, res) => {
    require(res, 'apikey:read');
    const rows = db
      .prepare('SELECT * FROM api_keys WHERE org_id = ? ORDER BY created_at, id')
      .all(principalOf(res).orgId) as ApiKeyRow[];
    res.json({ api_keys: rows.map(keySummary) });
  });

  app.post('/api/api-keys', (req, res, next) => {
    void (async () => {
    require(res, 'apikey:write');
    const p = principalOf(res);
    const b = body(req);
    const name = reqText(b, 'name', 200);
    // Optional scopes restrict the key to a permission subset; omitted = all.
    let scopes: Permission[] | null = null;
    if (Array.isArray(b.scopes)) {
      scopes = [];
      for (const s of b.scopes) {
        if (typeof s !== 'string' || !isPermission(s)) {
          fail(422, 'Validation failed', [{ field: 'scopes', message: `unknown permission "${String(s)}"` }]);
        }
        scopes.push(s as Permission);
      }
      requireGrantable(res, scopes);
    } else if (![...PERMISSIONS].every((perm) => p.permissions.has(perm))) {
      // "Unscoped" means "everything the creator can do", not "everything there
      // is". A principal holding every permission still mints the historical
      // unscoped key (stored as ''); anyone else gets their own set pinned onto
      // the key, so it can never outrank them.
      scopes = [...p.permissions].sort();
    }
    const minted = await mintApiKey(db, p.orgId, name, p.userId, now(), scopes);
    logEvent('apikey_created', p.orgId, p.userId, req, { prefix: minted.summary.prefix });
    res.status(201).json({ api_key: minted.summary, secret: minted.secret });
    })().catch(next);
  });

  app.delete('/api/api-keys/:id', (req, res) => {
    require(res, 'apikey:write');
    const p = principalOf(res);
    const id = idParam(req);
    const row = id ? (db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as ApiKeyRow | undefined) : undefined;
    if (!row || row.org_id !== p.orgId) fail(404, 'API key not found');
    if (!row.revoked_at) {
      db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(nowIso(now()), row.id);
      logEvent('apikey_revoked', p.orgId, p.userId, req, { prefix: row.prefix });
    }
    res.json({ ok: true });
  });

  // ── Terminal error middleware ──────────────────────────────────────
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof DomainError) {
      res.status(err.status).json({ ...err.extra, error: err.message, details: err.details });
      return;
    }
    const refused = requestError(err);
    if (refused) {
      res.status(refused.status).json(refused.body);
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
