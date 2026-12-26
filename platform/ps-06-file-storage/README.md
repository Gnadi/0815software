# PS-06 · File / Object Storage

Shared blob store for the 0815software platform. Modules that produce files —
invoice PDFs, product images, report exports, uploaded documents — put them
here through one API instead of each writing to its own disk and reinventing
checksums, metadata and signed links.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto only).

## What it is

- **Buckets** group objects; **objects** are addressed by `bucket` + `key`.
- **Content-addressed** — each object stores its `size` and SHA-256 `sha256`,
  plus a `content_type` and free-form string `metadata`.
- **Signed download URLs** — mint a short-lived HMAC-signed URL that serves
  the bytes **without a session**, so a module can hand a link straight to a
  browser. Tampered or expired links are rejected.
- **Write-once until a day** — an object stored with `retain_until` can be
  neither replaced nor deleted before that day is over
  ([Retention](#retention)).
- **Self-contained storage** — object bytes live in SQLite as BLOBs by
  default (zero external services); a real deployment can swap in an
  S3-compatible backend behind the same API.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (object bytes as BLOBs)      |
| Crypto  | Node built-in SHA-256 + HMAC-SHA256 (URLs)  |
| Tests   | Vitest + Supertest (offline, deterministic) |

Runtime dependencies: `express`, `better-sqlite3`. Nothing else.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-06-file-storage
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4006
```

```sh
curl -s localhost:4006/api/health
# create a bucket + store an object (service token):
curl -s -X POST localhost:4006/api/buckets \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"name":"documents"}'
curl -s -X PUT localhost:4006/api/objects/documents/hello.txt \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d "{\"content_base64\":\"$(printf 'hi' | base64)\",\"content_type\":\"text/plain\"}"
# mint a signed download URL and fetch it (no auth needed):
curl -s -X POST localhost:4006/api/objects/documents/hello.txt/sign \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' -d '{"ttl_seconds":300}'
```

## API

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | public | Liveness. |
| `POST /api/login` · `POST /api/logout` | public | Admin session. |
| `GET /api/download?bucket=&key=&expires=&sig=` | signature | Public, signed object download. |
| `POST /api/buckets` · `GET /api/buckets` | caller | Create / list buckets. |
| `PUT /api/objects/:bucket/:key` | caller | Store (create/overwrite) an object; `retain_until` (YYYY-MM-DD) puts it under retention. 409 for other bytes while it is. |
| `GET /api/objects/:bucket/:key` | caller | Fetch object bytes (base64) + metadata. |
| `GET /api/objects/:bucket/:key/meta` | caller | Object metadata only. |
| `POST /api/objects/:bucket/:key/sign` | caller | Mint a signed, time-limited download URL. |
| `DELETE /api/objects/:bucket/:key` | caller | Delete an object. 409 while it is under retention. |
| `GET /api/objects/:bucket` | caller | List objects in a bucket by key, paged — `?limit=` (default 50, max 200), `?offset=` — answering `{ objects, total, limit, offset }`. Buckets stay whole: a handful of names, not a growing record. |

A **caller** is the admin session or a module presenting `X-Service-Token`.

## Retention

A document somebody has to keep by law is stored with its last day:
`{"content_base64": "…", "retain_until": "2034-12-31"}`. Until that day is over
— everywhere, counted in UTC−12 —

- the **same bytes** succeed, so a caller can retry. Content type and metadata
  stay as first stored;
- **other bytes** are a 409. A corrected rendering is another document and goes
  under a **new key**, beside the one it corrects; there are no versions here;
- a **deletion** is a 409 that names the day, for the administrator as well;
- the day can be moved **later**, by the same bytes with a later one, and never
  earlier. An earlier one is no error: the answer's `retain_until` says what
  stands. A day more than a hundred years ahead is refused, since a typing
  mistake could not be taken back.

After it, and without `retain_until`, an object is replaced and deleted as
ever. The day belongs to the object and not to the bucket, because the caller
knows the document: its date, the country, the kind. What is stored already
gets its day by being sent again. The metric `files_objects_retained` counts
what is held today.

The route refuses, and so do triggers on the row (`server/db.ts`): a repair
script, an emptied bucket or `INSERT OR REPLACE` fail there. Pinned by
`test/retention.test.ts`.

| Module | Bucket | Kept until |
| --- | --- | --- |
| MOD-04 | `invoices` | end of the year on the document plus 8 years (DE), 7 (AT), 10 (elsewhere) |
| MOD-09 | `documents` | the end of the document's retention class; no class, no day |
| MOD-12 | `mod-12-attachments` | not at all: attachments have to stay erasable |

**What this does not protect from.** Whoever has the database file, its volume
or the server can drop the triggers, change the file, set the clock ahead, or
delete everything. An altered object is **not detected on reading**: bytes and
`sha256` sit in the same row, and reading does not compare them. MOD-04 compares
with its own checksum when it hands a document over, not later. Against loss
and tampering on the server, keep backups on a target with an object lock
([BACKUP-RESTORE](../../docs/BACKUP-RESTORE.md)). There are no signatures and no
trusted timestamps, and there is no legal hold here: MOD-09 has one for its own
documents, which keeps MOD-09 from asking for the deletion, but does not
lengthen the day in PS-06.

## Consumed by

Business Modules, over this API. File Storage depends on no Business Module.
Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to verify end-user
callers against PS-01's `POST /api/tokens/verify`; unset, the service runs
standalone on its own admin/service-token.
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
