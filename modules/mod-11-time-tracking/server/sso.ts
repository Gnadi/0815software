import {
  ACCESS_LEVELS,
  accessLevelFor,
  IdentityClient,
  modulePermission,
  secondFactorRefusal,
  secondFactorSetup,
  ServiceError,
  type AccessLevel,
} from '@0815software/platform-clients';
import { MODULE_SLUG } from './access.js';
import type { SessionCheck, SessionVerdict } from './auth.js';

/**
 * SSO login-exchange (copy-in, standalone). When IDENTITY_URL + IDENTITY_ORG
 * are set, PS-01 Identity validates the login and must grant access to
 * this module (`module:<slug>:<level>`, or `platform:admin`); the
 * module then issues its OWN local session, carrying that level, exactly as
 * before — only credential validation is delegated. When unset, mod-11 falls
 * back to its local admin credentials.
 */

/**
 * `null` -> SSO not configured, the caller should use local credentials.
 * Otherwise the verdict, and on success WHO PS-01 says this is — the module
 * stamps that on everything the resulting session goes on to do.
 */
export type LoginOutcome =
  | {
      ok: true;
      actor: string;
      /** What PS-01 says they may do in this module. */
      access: AccessLevel;
      /** Set when this sign-in enrolled the second factor: shown to the person once. */
      recoveryCodes: string[] | null;
      /**
       * The PS-01 session token that validated this login.
       *
       * Carried out of the exchange because some Platform Services gate their
       * READS behind a principal rather than the machine token — PS-07 Audit
       * Log is the one that matters to a shell: any module may WRITE an event
       * with the stack's service token, but reading the trail takes an
       * identity, which is the right boundary for a log of everyone's actions.
       * Forwarding this token as `Authorization: Bearer` is the sanctioned
       * identity-propagation path (`ClientOptions.identityToken`), and it means
       * a shell reads the audit log AS the person looking at the board, with
       * exactly their authority — not with a borrowed admin account. A module
       * that reads nothing as the person ignores it; it never leaves the server.
       */
      identityToken: string;
      /**
       * Everything PS-01 says they hold. A shell signs its user into the other
       * modules on the board and tells each the level these grant there
       * (MOD-15/16 `grants.ts`), so it has to keep them, not just its own level.
       */
      permissions: string[];
    }
  /**
   * `otp_required`: the password was right and the account has a second
   * factor — the form asks for the code. `otp_setup`: the organization
   * requires one this person has not set up — `setup` carries the QR code's
   * content, and the next code switches it on. `otp_invalid`: the code was
   * wrong (with `setup` again while enrolling, so the QR code stays shown).
   */
  | {
      ok: false;
      reason: 'rejected' | 'unavailable' | 'otp_required' | 'otp_invalid' | 'otp_setup';
      setup?: { secret: string; otpauth_uri: string } | null;
    }
  | null;
/** What the browser said about itself — PS-01 tells the person about a new device. */
export interface LoginDevice {
  user_agent?: string;
  ip?: string;
}
export type LoginVerifier = (
  username: unknown,
  password: unknown,
  otp?: unknown,
  device?: LoginDevice,
) => Promise<LoginOutcome>;

export interface SsoConfig {
  /** PS-01 base URL. Unset -> SSO off (local credentials). */
  identityUrl?: string;
  /** PS-01 org slug users authenticate against. */
  identityOrg?: string;
  /**
   * Legacy override: a single PS-01 permission that admits a user as a
   * manager of this module. Unset — the default — derives the level from the
   * user's `module:<slug>:<level>` permissions (`platform:admin` = manage).
   */
  identityPermission?: string;
}

/** Standalone default: defer to local credentials. */
export const nullVerifier: LoginVerifier = async () => null;

/**
 * Which credentials a deployment actually accepts. The login form reads this
 * (GET /api/auth-mode) to name the right ones: with SSO configured the local
 * admin login is rejected, so a form still advertising it points people at a
 * password that cannot work. Derived from the same two fields the verifier
 * switches on, so hint and behaviour cannot drift apart.
 */
export type LoginMode = { sso: false } | { sso: true; org: string };

/** The standalone default: this module's own credentials. */
export const LOCAL_LOGIN: LoginMode = { sso: false };

/** The configured PS-01 target, or null when SSO is off. Checked once, read twice. */
function ssoTarget(cfg: SsoConfig): { url: string; org: string } | null {
  return cfg.identityUrl && cfg.identityOrg ? { url: cfg.identityUrl, org: cfg.identityOrg } : null;
}

export function loginModeOf(cfg: SsoConfig): LoginMode {
  const target = ssoTarget(cfg);
  return target ? { sso: true, org: target.org } : LOCAL_LOGIN;
}

/**
 * `serviceToken` is the stack's machine token. With it, PS-01 believes the
 * end user's address this module passes on (`deviceOf`, sent as
 * `X-Client-IP`) and limits failed logins per person rather than per module —
 * every login forwarded from here comes from this container's one address.
 */
export function buildLoginVerifier(cfg: SsoConfig, serviceToken?: string): LoginVerifier {
  const target = ssoTarget(cfg);
  if (!target) return nullVerifier;
  const org = target.org;
  const permission = cfg.identityPermission;
  const client = new IdentityClient({ baseUrl: target.url, serviceToken });
  return async (username, password, otp, device): Promise<LoginOutcome> => {
    if (typeof username !== 'string' || typeof password !== 'string') return { ok: false, reason: 'rejected' };
    try {
      // The second factor (PS-01 server/mfa.ts) is checked there, not here:
      // this module only carries the code across, as it does the password.
      const code = typeof otp === 'string' && otp.trim() !== '' ? otp.trim() : undefined;
      const { token, user, recovery_codes } = await client.login(org, username, password, code, device);
      const verdict = await client.verify(token);
      if (!verdict.valid) return { ok: false, reason: 'rejected' };
      // PS-01 returns the principal's permissions on verify (Phase 1).
      const perms = (verdict as { permissions?: string[] }).permissions ?? [];
      // No grant on this module is a rejected login, exactly as a missing
      // `platform:admin` was before levels existed.
      const access: AccessLevel | null = permission
        ? perms.includes(permission)
          ? 'manage'
          : null
        : accessLevelFor(perms, MODULE_SLUG);
      if (access === null) return { ok: false, reason: 'rejected' };
      // The PS-01 email is the identity worth recording: stable, unique within
      // the organization, and readable by whoever reads the trail later.
      return { ok: true, actor: user.email, access, recoveryCodes: recovery_codes ?? null, identityToken: token, permissions: perms };
    } catch (err) {
      // Both fail closed — SSO, once configured, is never silently bypassed by
      // the local fallback. They are not the same answer to the caller though.
      // PS-01 answering "no" is a rejected credential; PS-01 being unreachable
      // is an outage, and reporting one as the other sends a user off to reset
      // a password that was never wrong while hiding a broken deployment from
      // whoever has to fix it.
      //
      // "PS-01 answered at all" was the test, and it is the wrong one:
      // `ServiceError` is raised for EVERY non-2xx, so a 500 from a
      // half-broken PS-01 and a 429 from its own login throttle both arrived
      // here as a wrong password. What is a verdict about the CREDENTIAL is a
      // 4xx that is not 429 — 401 for the wrong password, 403 for a missing
      // permission, 422 for a malformed request. A 5xx is the service failing,
      // and a 429 is it declining to answer yet; neither says anything about
      // whether the password was right.
      const factor = secondFactorRefusal(err);
      if (factor !== null) {
        const reason = factor === 'required' ? 'otp_required' : factor === 'setup' ? 'otp_setup' : 'otp_invalid';
        return { ok: false, reason, setup: secondFactorSetup(err) };
      }
      const verdictAboutTheCredential =
        err instanceof ServiceError && err.status >= 400 && err.status < 500 && err.status !== 429;
      if (verdictAboutTheCredential) return { ok: false, reason: 'rejected' };
      console.warn('[mod-11] identity login unavailable:', err);
      return { ok: false, reason: 'unavailable' };
    }
  };
}

/** How long one directory answer serves every session that asks within it. */
const DIRECTORY_CACHE_MS = 5_000;

/**
 * Asks PS-01 whether a session may go on, and at which level
 * (`auth.ts: openSessions`). `null` standalone: nothing to ask.
 *
 * The same rule as the login: the level PS-01 grants on this module (or the
 * legacy `IDENTITY_PERMISSION`), and no grant is the end of the session. Any
 * failure to get an answer — PS-01 down, slow, answering 5xx or 429 — is
 * `unreachable`, never `ended`: the session's grace period decides what an
 * outage costs, not a timeout.
 */
export function buildSessionCheck(cfg: SsoConfig, serviceToken?: string): SessionCheck | null {
  const target = ssoTarget(cfg);
  if (!target) return null;
  const org = target.org;
  const permission = cfg.identityPermission;
  // Short and without retries: a request is waiting on this answer.
  const client = new IdentityClient({ baseUrl: target.url, serviceToken, timeoutMs: 5_000, retries: 0 });
  const levelOf = (perms: readonly string[]): AccessLevel | null =>
    permission ? (perms.includes(permission) ? 'manage' : null) : accessLevelFor(perms, MODULE_SLUG);

  // The directory answers "who holds X" for the whole organization; one answer
  // per permission serves every shell session that comes due within seconds.
  type Holders = Map<string, { signedOutAt: number | null }>;
  const cache = new Map<string, { at: number; emails: Promise<Holders> }>();
  const holders = (perm: string): Promise<Holders> => {
    const hit = cache.get(perm);
    if (hit && Date.now() - hit.at < DIRECTORY_CACHE_MS) return hit.emails;
    const emails = client
      .holders(org, perm)
      .then(({ holders: list, signed_out = {} }): Holders => new Map(list.map((e) => [e.toLowerCase(), { signedOutAt: signed_out[e] === undefined ? null : Date.parse(signed_out[e]) }])));
    cache.set(perm, { at: Date.now(), emails });
    emails.catch(() => cache.delete(perm));
    return emails;
  };

  return async (link): Promise<SessionVerdict> => {
    try {
      if (link.kind === 'token') {
        const verdict = await client.verify(link.token);
        if (!verdict.valid) return { status: 'ended' };
        const access = levelOf((verdict as { permissions?: string[] }).permissions ?? []);
        return access ? { status: 'valid', access } : { status: 'ended' };
      }
      if (link.kind === 'delegation') {
        const verdict = await client.verifyDelegation(link.token, MODULE_SLUG);
        // Another organization's person is nobody here, whatever they hold there.
        if (!verdict.valid || verdict.org_slug !== org) return { status: 'ended' };
        const access = levelOf(verdict.permissions);
        return access ? { status: 'valid', access, actor: verdict.email } : { status: 'ended' };
      }
      if (!serviceToken) return { status: 'unreachable' };
      const email = link.email.toLowerCase();
      const asked = permission ? [permission] : ACCESS_LEVELS.map((level) => modulePermission(MODULE_SLUG, level));
      const held: string[] = [];
      let signedOutAt: number | null = null;
      for (const perm of asked) {
        const entry = (await holders(perm)).get(email);
        if (entry === undefined) continue;
        held.push(perm);
        signedOutAt = entry.signedOutAt;
      }
      const access = levelOf(held);
      return access ? { status: 'valid', access, signedOutAt } : { status: 'ended' };
    } catch {
      return { status: 'unreachable' };
    }
  };
}

/** The device hint a login carries to PS-01: what the browser says it is. */
export function deviceOf(req: { headers: Record<string, unknown>; ip?: string }): LoginDevice {
  const ua = req.headers['user-agent'];
  return { ...(typeof ua === 'string' ? { user_agent: ua.slice(0, 400) } : {}), ...(req.ip ? { ip: req.ip } : {}) };
}

/**
 * The 401 a login form reads to ask for the code, show the QR code to set
 * one up, or say the code was wrong — PS-01's contract, with the setup in the
 * `otp` detail so every form finds it in the one place it already looks.
 */
export function secondFactorAnswer(outcome: { reason: string; setup?: { secret: string; otpauth_uri: string } | null }): {
  error: string;
  details: { field: string; message: string; setup?: { secret: string; otpauth_uri: string } }[];
} {
  const message =
    outcome.reason === 'otp_required' ? 'is required' : outcome.reason === 'otp_setup' ? 'must be set up' : 'is invalid';
  const error =
    outcome.reason === 'otp_required'
      ? 'Second factor required'
      : outcome.reason === 'otp_setup'
        ? 'Set up two-factor sign-in to continue'
        : 'Invalid code';
  return { error, details: [{ field: 'otp', message, ...(outcome.setup ? { setup: outcome.setup } : {}) }] };
}
