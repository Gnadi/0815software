# PS-05 · Integration Hub

Centralized third-party integration service for the 0815software platform.
One place to manage OAuth-style connections and adapters to external SaaS,
so modules consume a normalized API instead of maintaining vendor clients
themselves.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto
only).

## What it is

- **Connections** store per-provider credentials **encrypted at rest**
  (AES-256-GCM). The plaintext is never written and never returned — every
  read is redacted.
- **Provider registry** (`google`, `microsoft`, `stripe`, `github`,
  `shopify`, `rest`, `graphql`) is config-as-code: base URL, outbound auth
  type, and inbound signature scheme, validated at boot.
- **Generic proxy** issues REST or GraphQL calls through a connection,
  decrypting the credentials and injecting the correct auth header — so a
  module never handles the secret itself. Every outbound call — the proxy and
  the OAuth token exchange alike — is checked first: a target resolving into
  private address space is refused with 403, so a connection cannot be aimed
  at the rest of the stack (`EGRESS_ALLOW_HOSTS` lists the exceptions).
- **Inbound webhooks** are verified per provider, each with **its own
  secret**: `WEBHOOK_SECRET_<PROVIDER>` when set (required for Stripe and
  Shopify, which issue theirs), else a key derived from `WEBHOOK_SECRET` —
  `printf 'webhook-secret:<provider>' | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET"`.
  The generic providers (`rest`, `graphql`) sign a timestamp with the body,
  `X-Signature: t=<unix>,v1=<hex hmac("<t>.<body>")>`, as Stripe does; a
  timestamp more than 5 minutes off is refused (403). Every accepted
  signature is remembered until it could no longer verify, so a replay is
  refused (409) — for GitHub and Shopify, whose schemes sign no timestamp,
  for 7 days. A delivery that fails verification is **not stored**, only
  counted (`integration_webhooks_rejected` on `/api/metrics`); stored ones are
  capped at 256 kB (413 above), 10 000 per provider, and expire after 30 days.
- **OAuth connect** (authorize/callback), **token refresh** and **sync jobs**
  all work: a real provider token exchange runs when that provider is
  configured, otherwise a deterministic offline mock completes the flow.
  Sync jobs advance `pending → done` on `POST /api/tick` via a pluggable
  per-provider adapter (mock by default).

## Mailboxes (provider `imap`)

A connection can be a mailbox: `POST /api/connections` with
`{ provider: "imap", name, credentials: { host, port?, security?, username,
password, mailbox? } }`. `security` is `tls` (port 993, the default) or
`starttls` (143) — there is no plaintext option, because the password would
travel in the clear. The credentials are validated on creation (a mailbox that
could never be opened is refused then, not at the first fetch) and stored
encrypted like every other connection's. The host goes through the same egress
check as the proxy, and the socket is opened to exactly the address the check
approved — so, unlike `fetch`, a DNS answer that changes in between cannot
redirect it.

| Route | What it does |
| --- | --- |
| `POST /api/connections/:id/mail/probe` | Log in, select the folder, count what is unread — the "test connection" button. |
| `POST /api/connections/:id/mail/fetch` `{ limit? }` | The oldest unread messages (default 20, at most 100), **parsed**: sender, subject, threading ids, readable text, attachments (base64), and `automated` — why it looks machine-sent (RFC 3834 auto-reply, bounce, mailing list), or null. **Nothing is marked read.** |
| `POST /api/connections/:id/mail/ack` `{ uidvalidity, uids }` | Mark messages read once the consumer stored them. UIDs mean something only within one UIDVALIDITY; if the folder was rebuilt since the fetch, nothing is marked and the answer is **409**. |
| `GET /api/export?subject=` | Admin, or the operator's token (scope `export`): connected accounts, remembered sign-ins and calls of one person — never a credential. |

Read and acknowledge are separate on purpose: should anything fail between
the two, the message is still unread and comes back — and the consumer
recognises it by its `message_id`. Nothing is lost and nothing is taken twice.

These three routes, and the redacted `GET /api/connections?provider=imap`
list, also accept the platform **service token** (`X-Service-Token`): a module
reads its mailbox as a machine. Creating, revoking and proxying stay an
administrator's.

Limits: a message over `MAIL_MAX_MESSAGE_BYTES` (10 MiB) comes as headers only
(`body_omitted: true`); one fetch carries at most `MAIL_MAX_FETCH_BYTES`
(25 MiB) and leaves the rest for the next (`remaining`); the mail server gets
`MAIL_TIMEOUT_SECONDS` (30) to answer. A message whose body cannot be
read — malformed, or built to keep the parser busy past five seconds — also
comes as headers only, so one message never holds up the mailbox. A refused login or an unreachable
server is **502** and recorded on the connection's events — what failed,
never a password or a message.

The parser (`server/mime.ts`) covers RFC 5322 headers, MIME multipart
(RFC 2045/2046), encoded words (RFC 2047) and parameters (RFC 2231), quoted-
printable and base64, and charsets including windows-1252. It is tested
against the RFCs' own examples (`test/mime.test.ts`); the IMAP client
(`server/imap.ts`, RFC 3501) against a local server over real TLS and STARTTLS
(`test/mailbox.test.ts`). It does not render HTML, verify signatures or
decrypt: a signed message's signature is one more attachment.

## Connector gateway (`/api/gateway`, `server/gateway.ts`)

The one place an AI agent (MOD-18) reaches anything outside the stack
([`docs/AI-AGENTS-PLAN.md`](../../docs/AI-AGENTS-PLAN.md) § 6, § 10). A connector
is **requested** (anyone the module lets), **set up** (address, sign-in),
**read** (`discover`: the remote server's `tools/list`, or the built-in Graph
pack), **tried** (`test`, reading only) and **approved** as one **version**:
the actions picked, per action the text the model reads (the admin may
shorten or replace it), its schema and whether it reads or writes. The
version is canonical JSON, hashed and append-only. Who may approve is the
calling module's decision — MOD-18 lets only `manage` — and PS-05 records the
person it names on every event.

Enforced here, on every call, not only in the module:

- **Only approved actions pass**, with the approved text: a description
  nobody approved never reaches a model (tool poisoning).
- **Drift lock.** Before each call the remote tool is listed again and its
  hash (name, description, schema, read-only hint) compared with the
  approved one. A difference blocks the call, marks the connector
  `changed` and records a `blocked` event until a new version is approved.
  The Graph pack is held to the same hash, so an update of this service that
  changes an approved action locks it too.
- **Classification only gets stricter**: a tool the server does not mark
  `readOnlyHint` is offered as `write` and counts as `read` only with an
  explicit `reviewed_read`. **A writing action runs only once approved by
  its person**: the call must carry `approved_by` equal to `person` (MOD-18
  sends it when the person approves a proposal), otherwise 409 — no run
  writes straight to a third-party system.
- **Sign-in per person** (OAuth 2.1, PKCE S256): Protected Resource Metadata
  (RFC 9728), the authorization server's metadata with its `issuer` checked,
  `resource` (RFC 8707), `iss` on the answer (RFC 9207). Client id: a
  registered app if one is entered (Entra always), else this service's
  **Client ID Metadata Document** at `GET /oauth/client.json`. Tokens are
  encrypted at rest and refreshed shortly before they run out; a refused
  refresh fails the run with the reason. A **company sign-in** (a static
  token) names the people who may use it, checked on every call.
- A **daily call limit** per connector, and a **call log** — who, which
  run, which action, how long, how big; never the content.
- Every outbound request passes the egress guard: a server inside the
  company network needs `EGRESS_ALLOW_HOSTS`.

**Microsoft 365** two ways, with the same action names (`m365.mail_search`,
`mail_read`, `calendar_list`, `files_search`, `file_read`, `people_search`,
`teams_chats`; `mail_draft` writes — a draft, never sent): kind `m365_graph`
runs the pack in `server/m365.ts` against Graph v1.0 through the customer's
Entra app, asking only for the scopes of the approved actions; template
`workiq` maps each action onto a tool of Microsoft's Work IQ MCP server
(`fetch`, `call_function`, `retrieve`, `fetch_blob`). The mapping is data:
Work IQ is in preview, and the admin's `discover` shows a mapped tool the
server does not offer, which then cannot be approved.

**Web** (kind `web`, prefix `web`, `server/web.ts`; docs/AI-AGENTS-BROWSER.md
§ 4 stage 1): `web.web_search` through a search API — provider-neutral, one
adapter per provider, Brave Search first, its key the connector's secret,
each search priced (`search_price_microcents`, default half a cent) into the
run's cost — and `web.web_read`, a page's title and main text (no scripts,
menus, footers or hidden elements, at most 20 000 characters, 3 MB fetched at
most). No sign-in. The admin approves a **rule**, pinned in the version
(`definition.web`): `public` (every public website minus `blocked_sites`) or
`list` (`allowed_sites` only), and `with_company_data` — whether a run that
also reads company data may read the web at all. Such a run (the caller sends
`company_data: true`) reads **only listed websites and never searches**: a
query or an address the agent composes would otherwise be a way out for that
data. A run whose **browser is signed in** somewhere counts as one, whatever
the caller sent: PS-05 asks PS-13, and no answer counts as yes. Each redirect is judged again, host and rule, before it is followed;
private addresses never pass the egress guard. Changing the rule or the
provider marks an approved connector `changed`; the key alone does not.

**Browser** (kind `browser`, prefix `browser`, `server/browser.ts`;
docs/AI-AGENTS-BROWSER.md § 4 stage 2): `browser.open`, `read`, `click`,
`type`, `select`, `back`, `upload`, `screenshot` and `request_help` in a real browser run by PS-13
(`BROWSER_URL`, this service's token granted `sessions` there). The rule is
the web rule plus `login_sites` (exact hosts where the run's person may take
over to sign in), `self_confirm_logins` (off by default) and, for check
agents, `preview_sites` (exact origins, often inside the network — PS-13
opens one only if its own `BROWSER_PREVIEW_ORIGINS` lists it too; absent,
not empty, when there are none, so older approvals stay as pinned), pinned as
`definition.browser` and handed to PS-13 with every session; no sign-in of
its own, no search. The actions count as reading: what would send, download
or pay waits for the person in the browser itself. One session per run
(`<connector>:<run_id>`); a run without `run_id` gets none. The caller waits
for its person through `browser/wait` and closes the browser when the run
ends. **Remembered sign-ins**: when the person gives the browser back with
"remember", this service collects the website's cookies from PS-13 once and
keeps them AES-256-GCM encrypted in `gateway_browser_sign_ins`, bound to
person + agent (`agent`, the caller's name for it) + website, for at most 30
days; the next session of that agent for that person starts with them. Every click and page is a call, so a browser connector's daily limit starts at 5 000 (others: 500); the admin sets it per connector.

| Route | |
| --- | --- |
| `GET/POST /api/gateway/connectors`, `GET /api/gateway/connectors/:id` | List, request `{ name, kind: mcp\|m365_graph\|web\|browser, template?: workiq, reason?, actor }`, one with its events. No secret, no token in any answer. |
| `PUT /api/gateway/connectors/:id/settings` | `{ url?, auth_mode?: person\|company\|none, tenant?, client_id?, secret?, allowed_people?, daily_limit?, actor }`; web: `{ search_provider?: brave, search_price_microcents?, site_rule?: public\|list, allowed_sites?, blocked_sites?, with_company_data? }`; browser: the same rule fields plus `{ login_sites?, self_confirm_logins?, preview_sites? }`. Changing address, sign-in or the web rule of an approved connector marks it `changed`. |
| `POST /api/gateway/connectors/:id/discover` · `/test` | Read the offer `{ actor, person? }`; try one offered reading action `{ action, arguments, person? }` (logged, not counted). |
| `POST /api/gateway/connectors/:id/approve` · `/withdraw` | Pin a new version `{ actions: [{ name, access?, description?, reviewed_read? }], actor }`; withdraw `{ reason, actor }` — effective at once. |
| `POST /api/gateway/connectors/:id/connect` · `DELETE …/accounts/:person` | Start a person's sign-in `{ person, return_to }` → `{ authorize_url }`; remove an account. `return_to` must be on `GATEWAY_RETURN_ORIGINS`. |
| `GET /oauth/client.json` · `GET /oauth/callback` | Public: the client document; the sign-in's return, which redirects to `return_to` with `connected=1` or `error=…`. |
| `GET /api/gateway/catalogue?person=` | The approved actions as `<prefix>.<name>` with the approved text and schema, and whether this person can use them now (`ready`, `reason`). |
| `POST /api/gateway/call` | `{ connector_id, action, arguments, person, run_id?, company_data?, approved_by?, agent?, idempotency_key?, repeat? }` → `{ result, text, bytes, version, cost_microcents }`. 409 not approved / changed / withdrawn / write without `approved_by` = `person` / not connected, 403 not on the company list, 422 arguments outside the schema, 429 daily limit. A write with an `idempotency_key` is carried out once: repeated after it went through it answers `{ already_done, at }` (409 with other arguments), and one that got no answer is a **504** — it may have been carried out — until the caller sends `repeat: true` because its person checked. |
| `GET /api/gateway/calls` | The call log, paged, `?connector_id=&person=&run_id=`. |
| `POST /api/gateway/browser/wait` · `/close` | `{ connector_id, person, run_id, wait?, timeout_ms? }` — the person's answer to a browser action, long-polled (≤ 25 s); the run's browser closes. |
| `POST /api/gateway/browser/files/give` | `{ connector_id, person, run_id, name, content }` — a file (base64, ≤ 10 MB) for the run's browser to upload after its person's yes; passed to PS-13, never stored. The one route with a larger body, read only after the caller is admitted. |
| `POST /api/gateway/browser/files/take` | `{ connector_id, person, run_id }` — what the run's browser downloaded after its person's yes, handed on once and never stored here. |
| `GET /api/gateway/browser/sign-ins?person=` · `DELETE …/sign-ins/:id?person=` · `DELETE …/sign-ins?person=` | A person's remembered sign-ins (agent, host, until when — never the cookies); delete one; delete all of them (when they leave). |

All `/api/gateway` routes take an admin session or a machine token granted
**`connectors`**.

## Language

People read the names of the connectors' actions and the reason why one is not
ready in the company's language, `DEFAULT_LANGUAGE` (`en`, `de`; an unknown code
refuses to start). What is stored and hashed stays English, so an approval
survives a change of the language; so does the text the model reads. Texts:
`shared/locales/`, held complete by `test/i18n.test.ts`
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Crypto  | AES-256-GCM (credentials) + HMAC-SHA256 (webhooks) |
| Tests   | Vitest + Supertest (injected fetch)         |

Runtime dependencies: `express`, `better-sqlite3`. Outbound calls use the
built-in `fetch`.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-05-integration-hub
npm install
# a real 32-byte key is required in production; the dev default is all-zero:
export INTEGRATION_ENCRYPTION_KEY=$(openssl rand -hex 32)
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4005
```

```sh
curl -s localhost:4005/api/health
TOKEN=$(curl -s -X POST localhost:4005/api/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | jq -r .token)
curl -s localhost:4005/api/connections -H "Authorization: Bearer $TOKEN"
```

The server refuses to start if `INTEGRATION_ENCRYPTION_KEY` is not exactly
64 hex characters. Production build: `npm run build && npm start`.

## API

Admin routes need a session (`POST /api/login`); the inbound webhook
receiver is public but signature-verified. Errors are `{ error, details? }`.

### Public

| Method & path | Purpose |
| ------------- | ------- |
| `GET /api/health` | Liveness. |
| `POST /api/login` · `POST /api/logout` | Admin session. |
| `POST /api/webhooks/:provider` | Inbound receiver — 401 missing / 403 bad or stale / 409 replay / 413 too large / 202 verified. |

### Admin

| Method & path | Purpose |
| ------------- | ------- |
| `GET /api/providers` | The provider registry. |
| `GET/POST /api/connections`, `GET /api/connections/:id` | List / create / fetch (credentials redacted). |
| `DELETE /api/connections/:id` · `POST /api/connections/:id/refresh` | Revoke (the credentials are deleted; proxy, GraphQL, refresh and sync answer 409 from then on) / refresh the connection's token. |
| `GET /api/connections/:provider/authorize` · `/callback` | OAuth connect flow (real when configured, mock otherwise). |
| `POST /api/connections/:id/proxy` · `/graphql` | Generic REST / GraphQL proxy with injected auth. |
| `GET /api/webhook-events`, `GET /api/webhook-events/:id` | Inbound webhook log, newest first. The list is paged — `?limit=` (default 50, max 200), `?offset=` — and answers `{ webhook_events, total, limit, offset }`. |
| `POST /api/connections/:id/sync` · `GET /api/sync-jobs` · `POST /api/tick` | Enqueue and drive outbound sync jobs. `GET /api/sync-jobs` is paged like the webhook log: `{ sync_jobs, total, limit, offset }`. Connections stay whole — configuration, not a growing record. |

## Consumed by

Business Modules, over this API — MOD-12 reads its support mailbox and MOD-04
the one suppliers send invoices to through the mail routes. The Integration Hub depends on no Business Module. Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to verify
end-user callers against PS-01's `POST /api/tokens/verify`; unset, the
service runs standalone on its own admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

Covers fail-fast key validation, credentials encrypted at rest (no
plaintext ever returned or stored), inbound webhook signature verification
(401/403/409/202, replay, stale timestamp, a secret per provider, nothing
unverified stored), and the proxy injecting the correct auth
header + shaping REST and GraphQL requests (against a mocked `fetch`).

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
