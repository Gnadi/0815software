# PS-03 · Notification Hub

Centralized notification service for the 0815software platform. One place
to compose, template, queue and deliver messages across every channel, so
no module has to integrate a mail provider or push service directly.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto
only).

## What it is

- **Channels** (`email`, `sms`, `push`, `slack`, `teams`, `discord`,
  `webhook`) each point at a **provider**. The default `console` provider
  is a no-op that "delivers" without any external call. Real single-`fetch`
  adapters (no SDKs) ship for email (`resend-email`), SMS (`twilio-sms`),
  chat (`slack` / `teams` / `discord` incoming webhooks) and generic
  `webhook`. A channel URL that resolves into private address space is
  refused and the message dead lettered — a channel is an outbound target
  like any other, and this service sits inside the customer's network
  (`EGRESS_ALLOW_HOSTS` lists what may be reached).
- **Graceful degradation**: a channel whose real provider is not configured
  (an email channel with no `RESEND_API_KEY`, an SMS channel with no Twilio
  credentials, a chat channel with no webhook url) automatically falls back
  to the console provider, so a send still succeeds — mirroring the
  marketing site's contact form.
- **Templates** are versioned, with `{{variable}}` interpolation. Values
  are HTML-escaped for markup channels; a missing variable is a 422.
- **Messages** are a retryable queue: each is rendered at enqueue, then
  delivered on `POST /api/tick` with an exponential backoff schedule and
  dead-lettering after `MAX_ATTEMPTS`. Idempotency keys dedupe sends.

## People, not only addresses

Besides delivering a message to an address, PS-03 decides whether a PERSON
should be interrupted — now, in the morning briefing or the end-of-day
wrap-up, or not at all — and on which device (docs/NOTIFICATIONS-PLAN.md).

- **Web Push** on Node's crypto: message encryption per RFC 8291
  (`aes128gcm`, RFC 8188) and VAPID per RFC 8292 (`server/webpush.ts`),
  pinned byte for byte to the RFC 8291 Appendix A vector. Endpoints are
  limited to the browsers' push services (`PUSH_ALLOWED_HOSTS` adds more).
- **Events** from the modules (`POST /api/events`, service token): module,
  kind, category, urgency `now` · `digest` · `badge`, recipients, a title safe
  on a lock screen and a detail that is not. The person who caused it is
  never told; the same key for the same person is one notification.
- **Preferences** per person over the administrator's defaults: briefing and
  wrap-up times, working days, quiet hours, push / mail / both, details on the
  lock screen, muted categories. Security and on-call events pass quiet hours;
  security events pass mutes.
- **The tick** pushes what is due, falls back to mail when no device takes
  it, sends each digest once per person, kind and local date, drops dead
  subscriptions, and forgets handled notifications after 60 days.
- **The stack about itself** (`server/ops.ts`): Alertmanager's webhook and
  `POST /api/ops/events` (a failed backup) reach the administrators named in
  `ops_recipients`, through quiet hours — in addition to the operator's own
  alert channel, never instead of it.

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/push/public-key` | none | The VAPID public key browsers subscribe with (null without `VAPID_PRIVATE_KEY`). |
| `POST /api/events` | service token | Report an event for people. |
| `POST /api/push/subscriptions` · `GET` · `POST …/remove` | service token | A person's devices (a shell on their behalf). |
| `GET/PUT /api/prefs` | service token | A person's preferences (overrides only are stored). |
| `GET/PUT /api/notify/settings` | service token | Defaults, mail channel, `ops_recipients`. |
| `GET /api/notifications` | service token | A person's notifications, newest first, muted ones left out: `?recipient=` plus `?limit=` (default 50, max 200) and `?offset=`; answers `{ notifications, total, limit, offset }`. |
| `POST /api/ops/events` · `POST /api/alerts/alertmanager` | service token (Bearer for Alertmanager) | The stack about itself. |

Settings: `VAPID_PRIVATE_KEY` (32 bytes, base64url or 64 hex characters —
unset means no push, mail and digests only; rotating it orphans every
subscription), `VAPID_SUBJECT` (`mailto:` or `https:`), `PUSH_ALLOWED_HOSTS`.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Tests   | Vitest + Supertest (injected clock + fetch) |

Runtime dependencies: `express`, `better-sqlite3`. The Resend and webhook
providers use the built-in `fetch`.

## Language

The briefing, the wrap-up, the neutral lock-screen line and what the stack
reports about itself (`server/ops-texts.ts`: Prometheus rules and backups
arrive in English and are translated here) are in the company's language,
`DEFAULT_LANGUAGE` (`en`, `de`; an unknown code refuses to start). What modules
send arrives in that language already and is passed on as it came. Texts:
`shared/locales/`, held complete by `test/i18n.test.ts`
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-03-notification-hub
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4003
```

```sh
curl -s localhost:4003/api/health
# submit a message (service token):
curl -s -X POST localhost:4003/api/send \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"channel":"transactional-email","to":"a@b.c","template_key":"welcome-email","variables":{"name":"Ada","org":"Acme"}}'
# admin: flush the queue
TOKEN=$(curl -s -X POST localhost:4003/api/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | jq -r .token)
curl -s -X POST localhost:4003/api/tick -H "Authorization: Bearer $TOKEN"
```

Production build: `npm run build && npm start`.

## Sending email

Every email channel goes out through the stack's one mail transport:

1. **The company's own mail server** when `SMTP_HOST` is set (Exchange,
   Postfix, a provider's relay). This is the usual choice for a stack in the
   company network ([`docs/NETWORK.md`](../../docs/NETWORK.md)).
2. **Resend** when only `RESEND_API_KEY` is set.
3. **The console** otherwise: marked sent, nothing leaves.

The vendor name a channel was created with (`resend-email`, `smtp-email`)
does not pick the transport. Every database has a seeded `resend-email`
channel (`transactional-email` — the only one production creates), and switching a running stack to its own server should be a
setting, not a database edit.

| Variable | Default | |
| --- | --- | --- |
| `SMTP_HOST` | — | the server; unset = no SMTP |
| `SMTP_SECURE` | `starttls` | `starttls` (refused when the server does not offer it), `tls` (from the first byte), `none` (only with `SMTP_ALLOW_PLAINTEXT=true`) |
| `SMTP_PORT` | 587 / 465 / 25 | by `SMTP_SECURE` |
| `SMTP_USER`, `SMTP_PASSWORD` | — | both or neither; never sent over an unencrypted connection |
| `MAIL_FROM` | — | required with SMTP, e.g. `Firma GmbH <rechnung@firma.de>`; a channel's own `config.from` wins unless it is a reserved example domain such as the seeded `notify@example.com` |
| `SMTP_CA_FILE` | — | PEM of the company's root, for a server whose certificate it signed |
| `SMTP_TIMEOUT_SECONDS` | 30 | 5–300: how long the server may stay silent, from the first connection attempt on. A whole delivery gets four times that |

Every half-configuration stops the start instead of failing mail by mail:
a password without a user, a plaintext relay nobody agreed to, an unreadable
CA file. A reply the server will give again (a `5xx`, a recipient that is not
one address) marks the message dead at once, with the server's own words in
`last_error`. A `4xx` (greylisting, a busy server) and a server that cannot be
reached go back to the queue's backoff. `test/smtp.test.ts` runs the whole
dialogue (STARTTLS, AUTH PLAIN and LOGIN, DATA) against an SMTP server in the
test.

## API

Admin routes need a session (`POST /api/login`); machine routes take a caller's
own token from `SERVICE_CALLERS`, scoped `send`, `events`, `people`,
`settings`, `ops` or `tick` (401 unknown token, 403 not granted). Errors are `{ error, details? }`.

### Public / service-token

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | none | Liveness. |
| `POST /api/login` · `POST /api/logout` | none | Admin session. |
| `POST /api/send` | `X-Service-Token` | Enqueue a message (raw or from a template). A raw `body` is plain text and is mailed as such; markup comes from a mail template, whose variables are escaped. |

### Admin

| Method & path | Purpose |
| ------------- | ------- |
| `GET/POST /api/channels`, `PATCH /api/channels/:id` | Channel admin. |
| `GET/POST /api/templates`, `GET /api/templates/:key` | Versioned templates. |
| `POST /api/templates/:key/versions` | Append a version. |
| `POST /api/templates/:key/preview` | Render without sending. |
| `GET /api/messages`, `GET /api/messages/:id` | Queue view + event history. The list is paged — `?limit=` (default 50, max 200), `?offset=`, `?status=` — and answers `{ messages, total, limit, offset }`, newest first. Channels, templates and a person's push devices stay whole: configuration, not growing records. |
| `POST /api/messages/:id/retry` | Requeue a failed/dead message. |
| `POST /api/tick` | Flush the delivery queue once. |

## Consumed by

Business Modules, over this API. The Notification Hub depends on no
Business Module. Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to
verify end-user callers against PS-01's `POST /api/tokens/verify`; unset, the
service runs standalone on its own admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

Covers template interpolation + HTML escaping + missing-variable 422 +
preview, console-provider send with no network call, idempotent sends,
template rendering on send, failing-provider backoff → dead-letter →
retry, and graceful degradation of an unconfigured email channel.

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
