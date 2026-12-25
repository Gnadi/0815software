# PS-01 · Identity

Shared authentication and authorization service for the 0815software
platform. Every Business Module delegates *who is this* and *what may they
do* to Identity instead of shipping its own auth stack.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto
only — no auth libraries).

## What it is

A single authority for identity and access across all modules: one login,
one set of users and roles, strict multi-tenant isolation. It issues
stateless HMAC session tokens and API keys, and exposes
`POST /api/tokens/verify` as the contract other services use to check a
caller's identity.

- **Passwords** are hashed with Node's `crypto.scrypt` (`scrypt:<salt>:<key>`);
  unknown-account logins burn equal work so timing never leaks existence.
- **Sessions** are stateless tokens `<userId>.<orgId>.<tokenVersion>.<expiry>.<hmac>`;
  signing out puts that one on a list until it would have expired. A password
  change, "sign out everywhere", an administrator ending someone's sessions and
  disabling an account all end **everything the person has open**: every token
  (`token_version`), the AI apps connected to their account, and — through
  `signed_out` in the directory answer — the sessions and personal MCP keys
  modules opened for them before (`test/ending-access.test.ts`). API keys
  belong to the company, not the person, and go only with erasure.
- **Who did it.** Every administrative event on the trail carries the acting
  person (`by_user_id`) or the API key's prefix (`by_api_key`), roles given
  and taken included.
- **API keys** (`psk_<prefix>.<secret>`) authenticate machines; only a
  scrypt hash of the secret half is stored and the full key is shown once.
- **Multi-tenancy**: every authenticated query is scoped to the caller's
  organization; a resource in another tenant returns **404**, never 403.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Crypto  | Node built-in `scrypt` + HMAC-SHA256        |
| Tests   | Vitest + Supertest                          |

Runtime dependencies: `express`, `better-sqlite3`. Nothing else.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-01-identity
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot
npm run dev:api     # API on http://localhost:4001
```

Seeded demo tenants (two orgs, to demonstrate isolation) — in development
only. In production (`NODE_ENV=production`) an empty database gets the
customer's organization and one owner from `OWNER_ORG`, `OWNER_EMAIL` and
`OWNER_PASSWORD` (all three or none, password ≥ 16 characters; created while
that organization does not exist, never touched afterwards). With neither those
nor `DEMO_DATA=true` the service refuses to start on an empty database, and it
warns at every start while demo accounts are active in a production database.
`DEMO_DATA=false` turns the demo tenants off in development too.


| Org      | Email               | Password      | Role   |
| -------- | ------------------- | ------------- | ------ |
| `acme`   | `owner@acme.test`   | `demo-owner`  | owner  |
| `acme`   | `admin@acme.test`   | `demo-admin`  | admin  |
| `acme`   | `member@acme.test`  | `demo-member` | member |
| `globex` | `owner@globex.test` | `demo-owner`  | owner  |

```sh
curl -s localhost:4001/api/health
curl -s -X POST localhost:4001/api/login \
  -H 'Content-Type: application/json' \
  -d '{"org_slug":"acme","email":"owner@acme.test","password":"demo-owner"}'
```

Production build: `npm run build && npm start`.

## API

Authenticate with the session cookie, a `Authorization: Bearer <session-token>`,
or a `Authorization: Bearer psk_...` API key. All errors are
`{ error, details? }` with status **422** (validation) · **401** (no
session) · **403** (insufficient permission) · **404** (not-found /
foreign tenant) · **409** (conflict).

### Public

| Method & path | Purpose |
| ------------- | ------- |
| `GET /api/health` | Liveness. |
| `POST /api/login` | `{org_slug,email,password,otp?}` → `{token,user}` + session cookie. Repeated failures against one account slow every further attempt down (no lockout on the password — see `server/throttle.ts`) — counted apart for an address the person signed in from in the last 90 days, so a stranger's guesses never slow or refuse the owner at their own desk; one attempt per address and five per account at a time, and wrong second-factor codes are capped (see Two-factor sign-in). **A module forwarding a sign-in** sends `X-Service-Token` (its own token, from a `SERVICE_CALLERS` entry granted `login`) and `X-Client-IP` (its own caller's address): the login rate limit is then per (that address, account) instead of per module container — otherwise 20 bad logins through one module lock everyone out of it. Without a token granted `login` the header is ignored (`server/forwarded-login.ts`). |
| `POST /api/login/mfa` | `{mfa_ticket,otp}` → `{token,user}`: the second half of a provider sign-in on an account with a second factor. |
| `POST /api/logout` | Clear the session cookie and end the token presented, wherever a copy of it is. |
| `GET /api/oauth/:provider/authorize` | `?org_slug=` → records a CSRF state nonce, 302 to the provider (or, only with `OAUTH_MOCK=true`, the offline mock IdP — production refuses to boot with it). `?redirect_uri=` must be same-site or allowlisted. |
| `GET /api/oauth/:provider/callback` | Consumes the state (single-use, 10-minute TTL), resolves the identity, links it to the account with that email, issues a session. Only an address the provider **verified** is taken (Google/OIDC `email_verified: true`; GitHub's primary verified `/user/emails` entry, never `login`; Microsoft only on a named tenant — `OAUTH_MICROSOFT_TENANT`, boot refuses `common`/`organizations`/`consumers`). An unknown identity is refused (403) unless its org is listed in `OAUTH_AUTO_PROVISION_ORGS`, where it becomes a new `member`. The mock IdP always provisions. With a `redirect_uri` the 302 carries only `?login_code=` — never the token or the MFA ticket, which a URL would leave in history, proxy logs and `Referer`. |
| `POST /api/oauth/exchange` | `{login_code}` → `{token,user}` + session cookie, or `{mfa_required, mfa_ticket}` when the account owes a second factor. The code is single-use, valid 60 seconds, stored only as SHA-256, and dies with a revocation in that minute; anything else is 401. |
| `GET /api/directory/holders` | **Machine route**, `X-Service-Token` of a caller in `SERVICE_CALLERS` granted `directory` (401 missing or unknown, 403 not granted). PS-01's own token towards PS-03 is `PLATFORM_SERVICE_TOKEN`. `?org_slug=&permission=` → `{holders: [email…]}`: active accounts holding the permission, with the same implication `tokens/verify` applies; and `signed_out: {email: ISO time}` for those whose sessions were ended since — what a module opened before that is over. |
| `POST /api/delegations` | **Machine route**, granted `delegation` (MOD-18). `{org_slug, email, modules: [slug…], label}` → 201 `{delegation, token}`: a person's standing permission for this service to act for them in the named modules while they are not there (an AI agent's scheduled run). The token `dlg.<id>.<secret>` is shown once; only `hmac('delegation.' + id + '.' + secret)` is stored. 404 for a person who is not active. |
| `POST /api/delegations/:id/revoke` · `GET /api/delegations?org_slug=` | **Machine route**, `delegation` — the issuing service's own delegations only. |
| `POST /api/delegations/verify` | Public, like `tokens/verify`: `{token, module}` → `{valid: false}` or `{valid: true, id, email, org_slug, permissions}`. A delegation has **no level of its own**: `permissions` are what the person holds now, so a changed role counts at once and a disabled person ends every delegation. Invalid when revoked, tampered, or not naming the module. |

| `GET /.well-known/oauth-authorization-server` | **OAuth 2.1 for MCP addresses** (`server/authorization.ts`, docs/MCP-SERVER-PLAN.md § 6). Metadata (RFC 8414): authorization code with PKCE S256, public clients, Client ID Metadata Documents. 404 while `OAUTH_RESOURCES` is empty. |
| `GET /oauth/authorize` | The page an AI app sends a person to. The client id is an https URL whose JSON names the app and its `redirect_uris`; a client or redirect that does not check out is shown an error and **never redirected**. `resource` (RFC 8707) must be one of `OAUTH_RESOURCES`. Not signed in: a sign-in form that posts to `/api/login` (same throttle and second factor); signed in: the consent page. Own CSP: no inline script, `frame-ancestors 'none'`. |
| `POST /oauth/authorize/decision` | From the consent page only (Origin checked, PS-01 cookie): `{ticket, approve}` → `{redirect_to}` with a code (60 s, single use) or `error=access_denied`. The ticket is the checked request, signed (`oauth-request.`) and bound to the person who saw it, 10 minutes. |
| `POST /oauth/token` | Form or JSON. `authorization_code` (code + `code_verifier` + `client_id` + `redirect_uri`) and `refresh_token` → `{access_token: oat.…, refresh_token: ort.…, expires_in: 3600, scope: mcp:read}`. A code redeemed twice, or a rotated refresh token presented again, ends the whole connection. Only MACs are stored (`oauth-code.`, `oauth-access.`, `oauth-refresh.`). |
| `POST /oauth/revoke` | RFC 7009: an access token ends alone, a refresh token ends the connection. |
| `POST /api/oauth/tokens/verify` | Public: `{token, resource}` → `{valid: false}` or `{valid: true, grant_id, email, org_slug, client_id, client_name, scope, permissions}`. A token for another address is `{valid: false}` exactly like an unknown one; permissions are the person's NOW. |
| `GET /api/oauth/grants?org_slug=&email=&resource=` · `POST /api/oauth/grants/:id/revoke` | **Machine routes**, granted `grants` (MOD-18's "Meine KI-Apps"): a person's connected apps, and "Trennen" (`{org_slug, email?, by}`; with `email`, only that person's). |

### Authenticated

| Method & path | Permission | Purpose |
| ------------- | ---------- | ------- |
| `GET /api/me` | any | Current identity, roles, permissions. |
| `POST /api/tokens/verify` | any | `{token}` → `{valid, claims?, permissions?, org_slug?}` — **cross-service contract**. A service admits only administrators of its own `org_slug` (`IDENTITY_ORG`). |
| `GET /api/permissions` | any | The permission catalog. |
| `POST /api/me/sessions/revoke` | any user | Invalidate all your sessions and disconnect your AI apps; returns a fresh token for this caller. |
| `GET /api/me/mfa` | any user | `{totp_enabled, enabled_at, recovery_codes_left}`. |
| `POST /api/me/mfa/totp/setup` | any user | `{current_password}` → `{secret, otpauth_uri}` for the authenticator app (pending for 15 minutes). |
| `POST /api/me/mfa/totp/confirm` | any user | `{otp}` — the first code switches the factor on, returns ten recovery codes **once**, signs out every other session. |
| `POST /api/me/mfa/totp/disable` | any user | `{current_password, otp}` (a code or a recovery code). |
| `POST /api/me/mfa/recovery-codes` | any user | `{current_password, otp}` → a fresh set of ten; the old set stops working. |
| `POST /api/users/:id/mfa/reset` | `user:write` | Remove someone's factor (lost phone); signs them out. Not for yourself, not for an account above you. |
| `POST /api/users/:id/sessions/revoke` | `user:write` | Invalidate all of a user's sessions and disconnect their AI apps. |
| `GET /api/orgs` | `org:read` | The caller's organization. |
| `PATCH /api/orgs/current` | `user:write` | `{mfa_required: boolean}` — the org's sign-in policy. Switching it on ends every other session opened without a factor; each person sets one up at next sign-in. |
| `POST /api/orgs` | `org:write` | Provision an organization (`{slug,name,owner?:{email,name,password}}`). Without an `owner` nobody can log into it. |
| `GET /api/users` | `user:read` | List users in the caller's org, oldest first: `?limit=` (default 50, max 200) and `?offset=`; returns `{ users, total, limit, offset }`. Out-of-range values are 422. |
| `POST /api/users` | `user:write` | Create a user (`{email,name,password,role_keys?}`). |
| `GET /api/users/:id` | `user:read` | Fetch a user (foreign tenant → 404). |
| `PATCH /api/users/:id` | `user:write` | Update name/status. Never disables (or erases) the last active holder of `org:write` (409). Disabling an active account (and erasing one) also records **`identity.person_left`** `{org_slug, email, reason, at}` for PS-02 when `WORKFLOW_URL` is set — written in the same transaction, sent from an outbox (`person_left_outbox`, `server/leavers.ts`) every 10 s, deleted once PS-02 took it, idempotency key `ps-01:left:<id>`. MOD-18 hears it and has PS-05 delete the person's remembered browser sign-ins. |
| `POST /api/users/:id/erase` | `user:write` | GDPR erasure: anonymizes email/name in place (row and id kept), scrambles the password, removes the second factor, ends sessions, disables the account for good, revokes the API keys it created. Not for an account above you. |
| `GET /api/export` | `user:write` | `?subject=<email>` → everything held about that person in the caller's org (subject access / portability; see `server/export.ts`). The operator's token (scope `export`) asks with `&org_slug=`. |
| `POST /api/users/:id/password` | `user:write` (other) or self | Set password; ends everything the person has open. Changing your **own** requires `current_password`. |
| `GET /api/roles` | `role:read` | System roles + org custom roles — whole, not paged: a role is configuration, not a growing record. |
| `POST /api/roles` | `role:write` | Create a custom role (`{key,name,permissions[]}`). |
| `POST /api/users/:id/roles` | `role:write` | Assign a role (`{role_id}`). |
| `DELETE /api/users/:id/roles/:roleId` | `role:write` | Unassign a role. Not from an account above you (403); never the last active holder of `org:write` (409). |
| `GET /api/api-keys` | `apikey:read` | List keys (prefixes only). |
| `POST /api/api-keys` | `apikey:write` | Mint a key — secret returned **once**. |
| `DELETE /api/api-keys/:id` | `apikey:write` | Revoke a key. |

## Two-factor sign-in

A person can add a second factor: a time-based one-time password (TOTP,
RFC 6238 — six digits, 30 seconds, SHA-1) from any authenticator app
(Google/Microsoft Authenticator, Aegis, 1Password, …). Implemented on Node's
crypto in `server/totp.ts` and pinned to the RFC 4226/6238/4648 reference
vectors (`test/totp.test.ts`); the flows live in `server/mfa.ts` and are
pinned by `test/mfa.test.ts`.

- **Login.** With a factor on the account, `POST /api/login` without `otp`
  answers **401** with `details: [{field: "otp", message: "is required"}]` —
  the signal a login form uses to show the code field. A wrong code is
  `is invalid`, is counted by the same per-account backoff as a wrong
  password, and goes on the trail as `mfa_failed`. The backoff is cleared
  only once the code holds, never by the password alone.
- **Guessing caps.** One attempt per account and address at a time, five
  addresses in all (one more is **429**). An MFA ticket dies after 5 wrong codes — start again with the
  password or the provider. 10 wrong codes on one account within 15 minutes
  lock its second factor (**429** + `Retry-After`, even for the right code);
  only someone past the password can trigger that, so it cannot be used to
  lock an owner out by their email alone (`AttemptGuard`, `test/attempts.test.ts`).
- **Every module.** A module that signs people in through PS-01
  (`server/sso.ts`, copy-in) carries the code across like the password, and
  answers with the same `details`; every login form shows the field when
  asked. One enrolment protects every module the person can reach.
- **Replay.** A code is accepted once: the step it belongs to is recorded and
  that step and every earlier one are refused afterwards. One step of clock
  drift either way is tolerated.
- **Recovery codes.** Ten single-use codes at enrolment (stored as SHA-256),
  usable wherever a code is asked for. Using one is on the trail with how many
  are left.
- **Provider sign-in (OAuth).** The provider proves the first factor only: for
  an account with a factor the callback returns (or, on a redirect, hands
  over through `POST /api/oauth/exchange`)
  `mfa_ticket` instead of a session, valid five minutes, and
  `POST /api/login/mfa` trades it plus a code for the session.
- **Changes ask for the password again**, so a stolen session can neither
  enrol the thief's phone nor switch the factor off. Switching it on signs out
  every other session.
- **Lost phone.** An administrator resets the factor
  (`POST /api/users/:id/mfa/reset`), capped like the password reset. The user
  list shows `mfa_enabled` for each person — never the secret.
- **Not yet:** a per-organization "two-factor required" policy (it needs an
  enrolment step inside the login), and a screen for setting it up — see
  [`docs/MOBILE-PLAN.md`](../../docs/MOBILE-PLAN.md).

The secret is stored as is, in the same class as the password hashes: the
database is key material either way (see `server/mfa.ts` for why encrypting it
under a key from the same environment buys nothing).

## Module permissions

Besides its own closed catalogue (`GET /api/permissions`), a role may carry
**module permissions** — `module:<slug>:<level>` with `<level>` one of `view`,
`edit`, `manage`, and `<slug>` a module's registry slug or `*`. PS-01 never
enforces them and knows no module by name; it stores them, returns them on
`tokens/verify`, and applies its grant caps to them with the modules'
implication (`manage` ⊃ `edit` ⊃ `view`, `*` covers every slug,
`platform:admin` covers everything). The grammar is
[`shared/module-access.ts`](./shared/module-access.ts); the contract the modules
build on it is [`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md).

## Language

The page where a person connects an AI app (`/oauth/authorize`) is in the
language of their browser, else in the company's. What this service tells a
person about their account (new device, password reset …) is in the company's
language, `DEFAULT_LANGUAGE` (`en`, `de`; an unknown code refuses to start).
Errors and the sign-in log stay English. Texts: `shared/locales/`, held complete
by `test/i18n.test.ts` ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).

## Consumed by

PS-01 tells PS-02 who left (`WORKFLOW_URL`, its own `PLATFORM_SERVICE_TOKEN`, scope `events` there); nothing waits on it: a PS-02 outage delays the event, never the disabling.

Business Modules, over this API. Identity depends on no Business Module.
See [`.env.example`](./.env.example) for the (commented-out) `IDENTITY_URL`
seam other Platform Services would use to verify tokens against PS-01 in a
real deployment.

## Tests

```sh
npm test            # the suite
npm run test:coverage   # the suite, with the coverage gate
```

Covers unknown-account login timing, tenant isolation (cross-org → 404),
RBAC (member forbidden / admin allowed), password-change token revocation,
API-key mint + revoke, and the `tokens/verify` round-trip.

**Coverage is a gate, not a report.** `vitest.config.ts` fails the run below
90% on statements, branches, functions and lines; the suite currently sits near
99%. This service is the one every other package authenticates through —
the other services all call `POST /api/tokens/verify`, and the SSO modules
delegate their login here — so a defect in it is a defect everywhere, and
successive reviews kept finding one in the branches nobody had executed.

Two things are tested as real processes rather than in-process, because that is
the only honest way to test them: `test/boot.test.ts` spawns `server/index.ts`
and asserts that the production boot guard actually refuses a default or blank
secret, that a good configuration serves and carries its security headers, and
that `npm run seed` provisions a database once and is a no-op the second time.
v8 cannot instrument a child process, so `server/index.ts` is excluded from the
coverage denominator — it is covered by those cases, just not countably.

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
