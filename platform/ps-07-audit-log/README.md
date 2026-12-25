# PS-07 · Audit Log

Tamper-evident, append-only activity trail for the 0815software platform.
Every module records *who did what to which resource* here instead of
scattering audit rows through its own database, and the log can be
cryptographically verified end to end.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto only).

## What it is

- **Append-only events** — `{actor, org, action, resource, before, after,
  metadata}` recorded with a service token, so any module can emit.
- **Hash-chained** — each event's SHA-256 `hash` covers its own content **and
  the previous event's hash**. The log is a chain: altering or deleting any
  past event breaks every hash after it.
- **Integrity verification** — `GET /api/verify` reports the first broken
  link, if any. Routinely it walks only what was appended since the last pass
  that held (a stored checkpoint, whose own hash is re-checked), so the cost
  grows with new events, not with the log's age. An edit *before* that
  checkpoint is caught only by `GET /api/verify?full=1`, which re-walks the
  whole live log and runs at most once a minute (429 otherwise) — schedule
  one. A failed pass drops the checkpoint, so no routine pass skips past a
  break.
- **Filtered reads** — list by `actor`, `resource`, `action`, `org` or
  `since`, newest first, behind the admin/identity gate.

- **Module activity as events** (optional, `WORKFLOW_URL`) — every record a
  *module* filed is forwarded to PS-02 as the event
  `audit.<module>.<action>` with `{resource, at, ref}` only (`ref` = `ps-07:<id>`): no actor, no
  before/after (`server/forward.ts`). Whoever reacts — MOD-18's agents
  started by an event — reads the record itself, with its person's rights.
  A cursor in `audit_meta` keeps the place: PS-02 being down delays events
  and loses none, the record's id is the idempotency key, and a fresh install
  starts at the end of the log. Sent with this service's own
  `PLATFORM_SERVICE_TOKEN` (scope `events` at PS-02).

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Crypto  | Node built-in SHA-256 (hash chain)          |
| Tests   | Vitest + Supertest (offline, deterministic) |

Runtime dependencies: `express`, `better-sqlite3`. Nothing else.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-07-audit-log
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4007
```

```sh
curl -s localhost:4007/api/health
# record an event (service token):
curl -s -X POST localhost:4007/api/events \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"actor":"user:1","org":"acme","action":"invoice.sent","resource":"invoice:INV-1"}'
# admin: verify chain integrity
TOKEN=$(curl -s -X POST localhost:4007/api/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | jq -r .token)
curl -s localhost:4007/api/verify -H "Authorization: Bearer $TOKEN"
```

## API

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | public | Liveness. |
| `POST /api/login` · `POST /api/logout` | public | Admin session. |
| `POST /api/events` | service token | Append an audit event to the chain. |
| `GET /api/events` | admin | List events, newest first (`?actor=&resource=&action=&org=&since=`), paged — `?limit=` (default 50, max 200), `?offset=` — answering `{ events, total, limit, offset }`; `total` counts every event the filters match. |
| `GET /api/verify` | admin | Verify the chain from the last checkpoint (`?full=1`: from the start, once a minute) → `{valid, count, broken_at?, broken_kind?, checked_from_id, full}`. |
| `GET /api/export` | admin | `?subject=` → every event the person caused (`actor`) or is mentioned in (resource, before/after), for subject access / portability. Never deletes. |
| `POST /api/rotate` | admin | Retention: delete the prefix of the chain older than `RETENTION_DAYS`, re-anchor so `/api/verify` still holds, and append an `audit.pruned` event under the caller (the admin user, or `ps-01:user:<id>` through the seam) with count, window, cutoff, previous and new anchor → `{pruned, anchor}`. `{retention_days}` may only **lengthen** the window (whole days ≥ `RETENTION_DAYS`, else 422); with `RETENTION_DAYS=0` (keep forever) nothing is pruned and any override is refused. |

## Consumed by

Business Modules, over this API. The Audit Log depends on no Business
Module. Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to verify
end-user callers against PS-01's `POST /api/tokens/verify`; unset, the
service runs standalone on its own admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
