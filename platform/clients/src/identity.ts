import { BaseClient, ServiceError } from './http.js';
import type { LoginResult, PageInfo, PageQuery, TokenVerdict } from './types.js';

/** Client for PS-01 Identity (default port 4001). */
export class IdentityClient extends BaseClient {
  /**
   * Authenticate an end user; returns a PS-01 session token. `otp` is the
   * second factor — a six-digit code or a recovery code — for an account that
   * has one or must set one up; see `secondFactorRefusal`. `device` is what
   * the browser said about itself, so PS-01 can tell the person about a
   * sign-in from a device it has not seen before.
   *
   * The device's address also travels as `X-Client-IP`. PS-01 reads it only
   * next to a valid `X-Service-Token` (sent when this client was built with
   * one), and then limits failed logins per person instead of per module:
   * every sign-in a module forwards comes from the module's one address, so
   * without it one person's typos locked everyone out of that module.
   */
  login(
    orgSlug: string,
    email: string,
    password: string,
    otp?: string,
    device?: { user_agent?: string; ip?: string },
  ): Promise<LoginResult> {
    return this.request<LoginResult>(
      'POST',
      '/api/login',
      {
        org_slug: orgSlug,
        email,
        password,
        ...(otp ? { otp } : {}),
        ...(device ? { device } : {}),
      },
      device?.ip ? { 'X-Client-IP': device.ip } : undefined,
    );
  }

  /** The cross-service contract: validate a session token and return its claims. */
  verify(token: string): Promise<TokenVerdict> {
    return this.apiPost<TokenVerdict>('/api/tokens/verify', { token });
  }

  /** Current principal (uses the forwarded identity token). */
  me(): Promise<{ user: unknown; roles: unknown[]; permissions: string[] }> {
    return this.apiGet('/api/me');
  }

  /** One page of the organization's people, oldest first. */
  listUsers(page: PageQuery = {}): Promise<{ users: IdentityUser[] } & PageInfo> {
    return this.users(page);
  }

  // ── The person's own account (identity token) ──────────────────────
  // What a shell's account page does on the person's behalf, with their own
  // PS-01 token — PS-01 decides, the shell only carries the request.

  account(): Promise<{ user: IdentityUser; organization: { mfa_required: boolean; name: string }; permissions: string[] }> {
    return this.apiGet('/api/me');
  }

  mfaStatus(): Promise<{ totp_enabled: boolean; enabled_at: string | null; recovery_codes_left: number }> {
    return this.apiGet('/api/me/mfa');
  }

  mfaSetup(currentPassword: string): Promise<{ secret: string; otpauth_uri: string; expires_in_s: number }> {
    return this.apiPost('/api/me/mfa/totp/setup', { current_password: currentPassword });
  }

  /** Switching the factor on ends every other session; `token` is this caller's fresh one. */
  mfaConfirm(otp: string): Promise<{ totp_enabled: true; recovery_codes: string[]; token: string }> {
    return this.apiPost('/api/me/mfa/totp/confirm', { otp });
  }

  mfaDisable(currentPassword: string, otp: string): Promise<{ totp_enabled: false }> {
    return this.apiPost('/api/me/mfa/totp/disable', { current_password: currentPassword, otp });
  }

  renewRecoveryCodes(currentPassword: string, otp: string): Promise<{ recovery_codes: string[] }> {
    return this.apiPost('/api/me/mfa/recovery-codes', { current_password: currentPassword, otp });
  }

  changePassword(userId: number, currentPassword: string, newPassword: string): Promise<{ ok: true }> {
    return this.apiPost(`/api/users/${userId}/password`, { current_password: currentPassword, new_password: newPassword });
  }

  revokeMySessions(): Promise<{ revoked: true; token: string | null }> {
    return this.apiPost('/api/me/sessions/revoke');
  }

  // ── Administration (the caller's PS-01 permissions decide) ────────

  /** One page of the organization's people; `total` says how many there are. */
  users(page: PageQuery = {}): Promise<{ users: IdentityUser[] } & PageInfo> {
    const qs = new URLSearchParams();
    if (page.limit !== undefined) qs.set('limit', String(page.limit));
    if (page.offset !== undefined) qs.set('offset', String(page.offset));
    return this.apiGet(`/api/users${qs.toString() ? `?${qs.toString()}` : ''}`);
  }

  resetUserMfa(userId: number): Promise<{ user: IdentityUser }> {
    return this.apiPost(`/api/users/${userId}/mfa/reset`);
  }

  revokeUserSessions(userId: number): Promise<{ revoked: true }> {
    return this.apiPost(`/api/users/${userId}/sessions/revoke`);
  }

  setMfaRequired(required: boolean): Promise<{ organization: { mfa_required: boolean } }> {
    return this.apiPatch('/api/orgs/current', { mfa_required: required });
  }

  /**
   * Who holds `permission` in the organization (service token): the emails a
   * module notifies when something waits for "whoever may approve here".
   * `signed_out` says since when a holder's earlier sessions are over (password
   * changed, signed out everywhere) — for those it ever happened to.
   */
  holders(orgSlug: string, permission: string): Promise<{ holders: string[]; signed_out?: Record<string, string> }> {
    return this.apiGet(`/api/directory/holders?org_slug=${encodeURIComponent(orgSlug)}&permission=${encodeURIComponent(permission)}`);
  }

  /**
   * A person's standing permission for this service to act for them in the
   * named modules (MOD-18, granted `delegation`). The token is shown once.
   */
  issueDelegation(input: { org_slug: string; email: string; modules: string[]; label: string }): Promise<{ delegation: Delegation; token: string }> {
    return this.apiPost('/api/delegations', input);
  }

  revokeDelegation(id: string): Promise<{ delegation: Delegation }> {
    return this.apiPost(`/api/delegations/${encodeURIComponent(id)}/revoke`, {});
  }

  /** Who a delegation stands for in `module`, with what they hold there NOW. Public, like `verify`. */
  verifyDelegation(token: string, module: string): Promise<DelegationVerdict> {
    return this.apiPost('/api/delegations/verify', { token, module });
  }

  /**
   * An AI app's OAuth access token, presented at an MCP address: whose it
   * is, which app holds it, and what the person holds NOW. Valid only for
   * the `resource` it was issued for. Public, like `verify`.
   */
  verifyAccessToken(token: string, resource: string): Promise<AccessTokenVerdict> {
    return this.apiPost('/api/oauth/tokens/verify', { token, resource });
  }

  /** "Meine KI-Apps": the AI apps connected to an MCP address (service token, granted `grants`). */
  listGrants(input: { org_slug: string; email?: string; resource?: string }): Promise<{ grants: OAuthGrant[] }> {
    const qs = new URLSearchParams({ org_slug: input.org_slug });
    if (input.email) qs.set('email', input.email);
    if (input.resource) qs.set('resource', input.resource);
    return this.apiGet(`/api/oauth/grants?${qs.toString()}`);
  }

  /** "Trennen": end a connection and all its tokens; with `email`, only if it is that person's. */
  revokeGrant(id: string, input: { org_slug: string; email?: string; by: string }): Promise<{ grant: OAuthGrant }> {
    return this.apiPost(`/api/oauth/grants/${encodeURIComponent(id)}/revoke`, input);
  }
}

export interface OAuthGrant {
  id: string;
  email: string;
  client_id: string;
  client_name: string;
  resource: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export type AccessTokenVerdict =
  | { valid: false }
  | { valid: true; grant_id: string; email: string; org_slug: string; client_id: string; client_name: string; scope: string; permissions: string[] };

export interface Delegation {
  id: string;
  email: string;
  modules: string[];
  label: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export type DelegationVerdict = { valid: false } | { valid: true; id: string; email: string; org_slug: string; permissions: string[] };

export interface IdentityUser {
  id: number;
  org_id: number;
  email: string;
  name: string;
  status: 'active' | 'disabled';
  mfa_enabled: boolean;
  created_at: string;
}

/**
 * Whether a refused PS-01 login was about the SECOND factor, and which way:
 * `required` — the password was right and the account wants a code (show the
 * code field); `setup` — the organization requires a factor this person has
 * not set up, and `secondFactorSetup` carries the QR code's content; `invalid`
 * — the code was wrong. Anything else is `null`, and the caller treats it as
 * it always did. Read from the error's field details, not its wording.
 */
export function secondFactorRefusal(err: unknown): 'required' | 'setup' | 'invalid' | null {
  if (!(err instanceof ServiceError) || err.status !== 401) return null;
  const details = (err.body as { details?: { field?: unknown; message?: unknown }[] } | null)?.details;
  const otp = Array.isArray(details) ? details.find((d) => d && d.field === 'otp') : undefined;
  if (!otp) return null;
  if (otp.message === 'is required') return 'required';
  if (otp.message === 'must be set up') return 'setup';
  return 'invalid';
}

/** The secret and otpauth URI of a pending enrolment, when PS-01 sent one. */
export function secondFactorSetup(err: unknown): { secret: string; otpauth_uri: string } | null {
  if (!(err instanceof ServiceError)) return null;
  const setup = (err.body as { mfa_setup?: { secret?: unknown; otpauth_uri?: unknown } } | null)?.mfa_setup;
  return setup && typeof setup.secret === 'string' && typeof setup.otpauth_uri === 'string'
    ? { secret: setup.secret, otpauth_uri: setup.otpauth_uri }
    : null;
}
