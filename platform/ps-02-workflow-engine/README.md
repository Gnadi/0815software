# PS-02 · Workflow Engine

Automation engine shared by every Business Module. Instead of each module
building its own cron jobs, event handlers and retry logic, they describe
workflows and let the engine run them.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto
only).

## What it is

- **Workflows** are versioned definitions — a set of steps and the legal
  transitions between them (`{initial, steps[], transitions{}, terminal[]}`).
- **Instances** are event-sourced: their current step and status are
  **folded from an append-only event stream at read time**, never stored,
  so nothing can drift.
- **Runs** are idempotent — a replay with the same `idempotency_key` and
  input returns the existing instance; a replay with a different input is a
  409 conflict.
- **Triggers** start workflows from events, schedules (interval-based, no
  catch-up backfill), inbound webhooks, or manually.
- **Outbound webhooks** are delivered with an HMAC `X-Signature`, an
  exponential backoff schedule, and dead-lettering after `MAX_ATTEMPTS`.
  A subscription pointing into private address space is refused and dead
  lettered with the reason: the service runs inside the customer's network,
  so "may register a webhook" must not become "may reach the stack". The
  stack's own hosts are exempt via `EGRESS_ALLOW_HOSTS`.
- A single `POST /api/tick` advances the scheduler and the delivery queue —
  drive it from cron, or call it in tests with an injected clock.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Tests   | Vitest + Supertest (injected clock + fetch) |

Runtime dependencies: `express`, `better-sqlite3`. Outbound HTTP uses the
built-in `fetch`.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-02-workflow-engine
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4002
```

```sh
curl -s localhost:4002/api/health
# admin session:
TOKEN=$(curl -s -X POST localhost:4002/api/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | jq -r .token)
curl -s localhost:4002/api/workflows -H "Authorization: Bearer $TOKEN"
# ingest an event (service token):
curl -s -X POST localhost:4002/api/events \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"type":"ticket.created","payload":{"ref":"TKT-1"}}'
```

Schedules advance when `POST /api/tick` is called (drive it from cron), or
set `TICK_INTERVAL_MS` to have the process advance the scheduler and delivery
queue on an internal timer. Production build: `npm run build && npm start`.

## API

Admin routes need a session cookie or `Authorization: Bearer <token>`
(from `POST /api/login`). Event ingestion takes a caller's own token from
`SERVICE_CALLERS` (scope `events`; the ticker's `tick`) instead — 401 for an
unknown token, 403 for one not granted the scope. Errors are `{ error, details? }`.

### Public / service-token

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | none | Liveness. |
| `POST /api/login` | none | `{username,password}` → admin token + cookie. |
| `POST /api/logout` | none | Clear the cookie. |
| `POST /api/events` | `X-Service-Token` | Ingest an event; matches `event` triggers, enqueues webhooks. Answers `{matched, instance_ids, enqueued, skipped, replayed}` — the fan-out is one transaction, and a trigger whose workflow is disabled is `skipped`, not an error. |
| `GET /api/export` | admin or `X-Service-Token` | `?subject=` → everything held about one person (GDPR Art. 15). Searched for in inputs, events and payloads. Scope `export`: the operator's token, `deploy/export-subject.mjs`. |
| `DELETE /api/instances/:id` | admin | Erase one **ended** instance with its events; 409 while it runs. |
| `GET/POST /api/subscriptions`, `DELETE /api/subscriptions/:id` | `X-Service-Token` (scope `subscribe`) | A service's own subscriptions: `{event_type, url, secret}` (secret ≥ 32 characters, chosen and kept by the caller, never shown again). Delivered like an admin's webhook — queued, `X-Signature` = hex HMAC-SHA256 of `subscription.` + the body under that secret (a domain of its own; an admin's webhook stays signed over the bare body), retried, egress-checked. A caller sees and removes only its own (another's is 404); the same type and URL again replaces the secret. MOD-18 uses this for agents started by an event. |
| `POST /api/hooks/:token` | the trigger's own hook secret in the path | Inbound webhook receiver: starts that one `webhook` trigger's workflow with `payload` as input (`idempotency_key` optional). Unknown or disabled is 404; a machine token is not accepted. |

### Admin

| Method & path | Purpose |
| ------------- | ------- |
| `GET/POST /api/workflows`, `GET /api/workflows/:key` | List / create / fetch (current version). |
| `POST /api/workflows/:key/versions` | Append a new version. |
| `POST /api/workflows/:key/run` | Start an instance (idempotent). |
| `GET/POST /api/triggers`, `PATCH /api/triggers/:id` | Trigger admin. Creating a `webhook` trigger returns its `hook_token` / `hook_path` once; only a SHA-256 digest is stored. |
| `POST /api/triggers/:id/hook-secret` | Rotate a webhook trigger's secret: the old URL stops at once, the new one is in this response only. |
| `GET /api/instances`, `GET /api/instances/:id` | Folded state + allowed transitions. The list is paged — `?limit=` (default 50, max 200), `?offset=`, filters `?workflow=` and `?status=running\|completed\|failed` (derived, filtered before the page is cut) — and answers `{ instances, total, limit, offset }`, newest first. |
| `POST /api/instances/:id/advance` | Advance to a step (illegal → 422). |
| `POST /api/instances/:id/cancel` | `{reason, by}`: end a running instance for good. It stays in the history as `failed`, with the reason and the person. A definition in which some step can reach no terminal step is refused (422), so this is for instances nobody carries on. |
| `GET/POST/DELETE /api/webhooks` | Outbound subscriptions. |
| `GET /api/deliveries`, `POST /api/deliveries/:id/retry` | Delivery queue. The list is paged like instances (`?status=` filter) and answers `{ deliveries, total, limit, offset }`. Workflows, triggers and webhooks are configuration and stay whole. |
| `POST /api/tick` | Drive scheduler + dispatcher once (at most 100 deliveries; `skipped: true` while another run is still in flight). |

## Consumed by

Business Modules, over this API. The Workflow Engine depends on no Business
Module. Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to verify
end-user callers against PS-01's `POST /api/tokens/verify`; unset, the
service runs standalone on its own admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

Covers idempotent runs (replay vs conflict), append-only folding + illegal
transitions, service-token gating on ingestion, per-trigger hook secrets (hashed, rotatable, never the machine token), the
no-backfill scheduler, and webhook backoff → dead-letter → retry (with an
injected clock and a mocked `fetch`).

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
