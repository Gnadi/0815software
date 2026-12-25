# MOD-02 · Admin Dashboard

Internal CRUD interface over any data model. Tables, filters, bulk actions,
exports. Part of the [0815software](https://0815software.com) module
catalogue — standard business software, AGPL-licensed, always free.

The dashboard is **config-driven**: you describe your data model once, in a
single TypeScript file, and the whole application — SQLite schema, REST API,
validation, list views, filter row, forms, CSV exports — derives from it.
No code generation, no migrations tool, no external services.

## Stack

Deliberately standard and boring:

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | ~500 lines of hand-rolled CSS, no framework   |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`, `react-dom`.
That's all.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-02-admin-dashboard
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3002
npm run dev:api

# terminal 2 — UI on :5192 (proxies /api to :3002)
npm run dev:web
```

Open http://localhost:5192 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3002
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional — it exists so you can (re)create the database
without starting the server. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Pointing it at your own data model

Everything lives in [`shared/resources.ts`](shared/resources.ts). A resource
is a name, a label and a list of fields:

```ts
{
  name: 'invoices',            // URL slug + SQLite table name
  label: 'Invoices',
  description: 'Outgoing invoices with payment status.',
  fields: [
    { name: 'number',   label: 'Invoice no.', type: 'text',   required: true, pattern: '^INV-\\d+$' },
    { name: 'amount',   label: 'Amount',      type: 'money',  required: true, min: 0 },
    { name: 'paid',     label: 'Paid',        type: 'boolean' },
    { name: 'due_date', label: 'Due date',    type: 'date' },
    { name: 'state',    label: 'State',       type: 'select', options: ['draft', 'sent', 'overdue'] },
  ],
}
```

Field types: `text`, `number`, `money`, `boolean`, `date`, `select`. A `money`
field is an amount in euros: typed and shown as `1.250,00`, stored, sent and
filtered (`f_price=125000`) as integer cents, exported as `1250.00`. Validation
options per field: `required`, `min`/`max` (number; cents for money), `maxLength`, `pattern`
+ `patternHint` (text), `options` (select). `hideInTable: true` keeps a
field out of the list view but in the form.

Add or edit resources, restart the server, done: tables are created with
`CREATE TABLE IF NOT EXISTS`, the sidebar, list view, filter row, form and
CSV export all follow the config. (Changing *fields of an existing table*
is a schema migration — SQLite makes that easy with `ALTER TABLE ADD
COLUMN`, or just delete `data.db` during development.)

The screens show your labels as you write them. For another language run
`npm run messages -- --write` and fill in `shared/locales/de.ts`; descriptions,
hints and options are found when they are marked `msg('…')`, as in the examples.
Field names and options stay what is saved, filtered by and exported.

Seed data for the three example resources (customers, products, orders)
lives in [`server/seed.ts`](server/seed.ts); replace it alongside your
config or delete the entries you don't need. Seeding only ever touches
empty tables.

## Features

- **List views** — full-text search across text/select columns, per-column
  filters (contains for text, exact for select/date/number, yes/no for
  boolean), click-to-sort on every column, pagination (25 rows/page).
- **CRUD** — create/edit in a modal form derived from the field config,
  server-side validation with per-field error messages, delete with
  confirmation.
- **Bulk actions** — select rows via checkboxes, then bulk delete or export
  exactly the selection as CSV.
- **CSV export** — per-resource full export (respects the active search,
  filters and sort), RFC-4180 quoting, served as a download.
- **Languages** — the screens, the example tables included, are in English and
  German, as each reader chooses ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).
  The module writes no documents or mails; CSV headers and stored values stay as
  they are (`test/resource-language.test.ts`).
- **Auth** — a local admin login from env vars, everybody's own with PS-01; signed session
  cookie naming a row in this database, so signing out ends it (HttpOnly, SameSite=Lax,
  optional Secure).

## Configuration

All via environment variables (see [`.env.example`](.env.example)):

| Variable            | Default                | Purpose                                  |
| ------------------- | ---------------------- | ---------------------------------------- |
| `PORT`              | `3002`                 | API / production server port             |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)          |
| `ADMIN_USERNAME`    | `admin`                | Login user                               |
| `ADMIN_PASSWORD`    | `admin`                | Login password — **change in prod**      |
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for the session cookie          |
| `SESSION_TTL_HOURS` | `12`                   | Session lifetime                         |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS                  |

The server prints a warning on startup while the default password is in
use. The dev server does not load `.env` files by itself — export the
variables in your shell or use `node --env-file`.

## API

All routes under `/api`, JSON in/out, session cookie required except for
`POST /api/login` and `GET /api/health`.

```
POST   /api/login                      {username, password} → session cookie
GET    /api/auth-mode                  local or SSO — which credentials to name
POST   /api/logout
GET    /api/config                     resource definitions
GET    /api/:resource                  ?search=&f_<field>=&sort=&dir=&limit=&offset=
                                       → {rows, total, limit, offset}; limit 50 by
                                       default, max 200 (422 beyond); total counts
                                       every matching row; ties sort by id
GET    /api/:resource/:id
POST   /api/:resource                  create (422 + details on validation error)
PUT    /api/:resource/:id              full update
DELETE /api/:resource/:id
POST   /api/:resource/bulk-delete      {ids: number[]}
GET    /api/:resource/export.csv       ?ids=1,2 for a selection, otherwise
                                       full export honouring search/filter/sort
```

## Scripts

| Script            | What it does                                            |
| ----------------- | ------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch)                             |
| `npm run dev:web` | Vite dev server with `/api` proxy                       |
| `npm run seed`    | Create/seed the SQLite database                         |
| `npm run build`   | Type-check (client + server) and build both to `dist/`  |
| `npm start`       | Run the production server (serves API + built client)   |
| `npm test`        | API smoke tests (Vitest + Supertest, in-memory SQLite)  |

## Deploy notes

This is an *internal* tool — put it behind your VPN or reverse proxy.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`) and `COOKIE_SECURE=true`, and terminate TLS in
  front (Caddy/nginx).
- Not a fit for serverless platforms: SQLite wants a persistent filesystem.
- Scope note: standalone this ships a single admin account. People with
  their own logins and `view` / `edit` / `manage` levels come from PS-01
  (see [Users and access levels](#users-and-access-levels)); per-resource or
  per-record permissions are commissioned work — exactly the kind
  0815software does.

## Out of scope

- **Relations between resources.** A field holds a value, not a reference to
  another resource's row; there are no joins, lookups or cascading deletes.
  Data that relates belongs in the module that owns that domain.
- **Business rules.** Validation is per field (required, type, options).
  Derived values, workflows and state transitions are what the business
  modules are for; this is a table editor over a data model.
- **Schema migrations.** Tables are created from the config; changing the
  fields of an existing table is an `ALTER TABLE` done by hand (see "Pointing
  it at your own data model").
- **Per-row permissions.** Access is per module (`view`/`edit`/`manage`), not
  per resource or per row.
- **Import.** Export is CSV; bulk import is not offered.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

## Platform integration (optional)

When `AUDIT_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, this module records key
state changes on [PS-07 Audit Log](../../platform/ps-07-audit-log) via the
shared [`@0815software/platform-clients`](../../platform/clients) package.
Calls are best-effort and opt-in — unset, the module runs standalone with no
outbound calls. See `server/platform.ts`.

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:admin-dashboard:view` | `view` | read everything, change nothing |
| `module:admin-dashboard:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:admin-dashboard:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. Beyond the method default, [`server/access.ts`](./server/access.ts) names: `POST /api/:resource/bulk-delete` → `manage`. A refused request answers **403**
`{ error, required, access }`; `GET /api/config` reports the caller's `access`.
Setting `IDENTITY_PERMISSION` restores the old rule (one permission, which
manages). The contract is in [`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md).

`GET /api/subject-export`, for the operator's token alone, answers what this module
holds about one person ([`docs/SUBJECT-EXPORT.md`](../../docs/SUBJECT-EXPORT.md)); the
rule for each table is in `server/subject-rows.ts`.

## The shell contract — appearing on a dashboard

`GET /api/summary`, for the modules `PEER_CALLERS` lists, is how this module
puts figures and short lists on a [MOD-15 Workspace](../mod-15-workspace)
board. The shape is `shared/summary.ts`, byte-identical in every module; the
values are computed by the same functions this module's own screens read, so a
widget cannot disagree with the module beside it.

Set `SHELL_ORIGIN` to the Workspace's origin and two more things follow: this
module can be framed by that one shell (`frame-ancestors` replaces the blanket
`X-Frame-Options: DENY`), and `POST /api/session/handoff` / `POST
/api/session/issue` open, so the Workspace can obtain a session for whoever is
using it. This module still mints its own sessions — the shell only asserts
who, and only because it holds the machine token and was named here.

With both unset — the default, and what a standalone install runs — the summary
endpoint is closed, the handoff routes are not mounted, and framing is denied
outright. See [`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).
