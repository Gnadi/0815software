# MOD-10 · CRM Lite

Contacts, companies, deals, an append-only activity log and a
config-driven pipeline. No AI upsells, no seat caps, no surprises. Part
of the [0815software](https://0815software.com) module catalogue —
standard business software, AGPL-licensed, always free.

**No AI. No seat caps. No telemetry. No external calls.** The whole app
is one Node process and one SQLite file. It never phones home, never
counts your users, and has no "contact sales" button.

Three correctness properties are the point of this module, and the test
suite proves each of them:

1. **Every stage change is an append-only event.** Moving a deal writes a
   row into `deal_stage_events` (from, to, kind, note, timestamp) that is
   never updated or deleted. The deal's `stage` column is a convenience
   cache for querying, and the domain layer guarantees it **always**
   equals the latest event's `to_stage` — a test asserts that invariant
   across a whole move sequence.
2. **Won and lost are terminal.** Once a deal is `won` or `lost` it
   cannot move again (→ 409). The only way out is an explicit **reopen**,
   a distinct action that appends a recorded `reopen` event back to an
   active stage.
3. **Everything derived is derived, never stored.** A deal's expected
   value (value × the current stage's win-probability) and every pipeline
   metric (per-stage counts and sums, win rate) are recomputed on read
   from the deals plus the one pipeline config file. Nothing derived ever
   hits a column, so nothing can drift.

## Stack

Deliberately standard and boring (identical to MOD-01 … MOD-09):

| Layer    | Choice                                      |
| -------- | ------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)       |
| API      | Node + Express 5                            |
| Storage  | better-sqlite3 (single file, zero services) |
| Styling  | Hand-rolled CSS, no framework               |
| Tests    | Vitest + Supertest                          |

Runtime dependencies: `express`, `better-sqlite3`, `react`,
`react-dom`. That's all — no CDN, no external services, no analytics.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-10-crm-lite
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3010
npm run dev:api

# terminal 2 — UI on :5200 (proxies /api to :3010)
npm run dev:web
```

Open http://localhost:5200 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3010
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

| Table               | What it holds                                                                 |
| ------------------- | ----------------------------------------------------------------------------- |
| `companies`         | Accounts: name, domain, notes.                                                |
| `contacts`          | People: name, email, phone, title, optional `company_id`.                     |
| `deals`             | Opportunities: title, `company_id`, optional `primary_contact_id`, value in integer cents, current `stage` (cache), note. |
| `deal_stage_events` | **Append-only.** One row per stage transition: `from_stage`, `to_stage`, `kind` (`open`/`move`/`reopen`), note, timestamp. |
| `activities`        | **Append-only** log: type (`call`/`email`/`meeting`/`note`), subject, body, optional `contact_id` and/or `deal_id`, optional follow-up `due_date`, `done`/`done_at`. |

Money is always integer cents (MOD-04's discipline); euros exist only at
the rendering edge (`shared/money.ts`). Deleting a **contact** clears it
from deals and from the activities noted on a deal (`ON DELETE SET NULL`), so
that history survives. An activity that hangs on the deleted contact alone, or
on a deleted deal alone, goes with it.

## Pipeline & stages — one config file

The pipeline lives in exactly one place:
[`server/pipeline-config.ts`](server/pipeline-config.ts). It is an
ordered list of stages, each with a `key`, a `label` and a default
win-`probability` (integer percent). The UI renders its kanban columns,
stage dropdowns and probabilities from this list (served to the client
via `GET /api/config`) — nothing hardcodes a stage anywhere else.

```ts
export const STAGES: Stage[] = [
  { key: 'lead',        label: 'Lead',        probability: 10,  terminal: false },
  { key: 'qualified',   label: 'Qualified',   probability: 30,  terminal: false },
  { key: 'proposal',    label: 'Proposal',    probability: 55,  terminal: false },
  { key: 'negotiation', label: 'Negotiation', probability: 80,  terminal: false },
  { key: 'won',         label: 'Won',         probability: 100, terminal: true  },
  { key: 'lost',        label: 'Lost',        probability: 0,   terminal: true  },
];
```

Rules enforced by a self-check that runs at import (misconfiguration
fails loudly at startup, never silently at runtime):

- stage keys are unique and lowercase; probabilities are integers 0–100;
- the **last two** stages are the terminal outcomes, in this exact order:
  `won` (probability 100) then `lost` (probability 0);
- only those two stages may be `terminal`.

Edit this file to reshape the pipeline — add a "discovery" stage, rename
"proposal", change a probability. Existing deals keep working; their
history is untouched.

## Deals — the lifecycle rules

- **Create** → the deal starts at the first stage (or a chosen active
  stage) and an `open` stage event is written in the same transaction, so
  the invariant holds from the very first moment.
- **Move** (`POST /api/deals/:id/stage`) → appends a `move` event and
  updates the cached `stage` in one transaction.
  - Unknown target stage → **422**.
  - Move to the **same** stage → **409** (documented no-op; no event is
    written).
  - Move a **terminal** (won/lost) deal → **409**.
- **Reopen** (`POST /api/deals/:id/reopen`) → the only way out of a
  terminal stage. Appends a `reopen` event (recorded forever) and moves
  the deal to an active stage.
  - Reopen a non-terminal deal → **409**; reopen **into** a terminal
    stage → **422**.
- **Expected value** = `round(value_cents × stage.probability / 100)` —
  derived on every read, never stored.

## Pipeline metrics

`GET /api/metrics[?from=YYYY-MM-DD&to=YYYY-MM-DD]` computes, entirely on
read:

- **per stage** — count of deals, sum of value, sum of expected value;
- **totals** across all stages;
- **win rate** — `won / (won + lost)`, restricted to deals that *closed*
  inside the date range (the date of the latest stage event that put them
  into `won`/`lost`). `rate` is `null` when nothing closed in range.

The dashboard renders these as a funnel and a set of stat tiles.

## Activity log & follow-ups

Activities are an append-only timeline linked to a contact and/or a deal
(at least one). They render newest-first on contact and deal detail
pages. An activity with a `due_date` is a **follow-up**;
`GET /api/followups` derives the open list (not done), flagging each as
`overdue` when its due date is in the past.

The **only** mutation the append-only log permits is toggling a
follow-up's `done` flag (`POST /api/activities/:id/done`), and even that
is recorded in `done_at`. Toggling an activity that has no due date →
**409**.

## API

All routes are under `/api`. Everything except `/api/health` and
`/api/login` requires a valid session cookie (`mod10_session`); without
one the API returns **401**.

| Method + path                     | Purpose                                             |
| --------------------------------- | --------------------------------------------------- |
| `POST /api/login`                 | Log in; sets the `mod10_session` cookie.            |
| `GET /api/auth-mode`              | Local or SSO — which credentials the form names.    |
| `POST /api/logout`                | Clear the session.                                  |
| `GET /api/me`                     | Current admin username.                             |
| `GET /api/config`                 | Pipeline stages + activity types (the UI's source). |
| `GET/POST /api/companies`         | List (`?search=`, paged) / create companies.        |
| `GET /api/companies/options`      | Every company's `{id, name}`, whole — the form pickers. |
| `GET/PUT/DELETE /api/companies/:id` | Detail (with contacts + deals) / update / delete. Delete → **409** if it has contacts or deals. |
| `GET/POST /api/contacts`          | List (filter `?search=`, `?company_id=`, paged) / create. |
| `GET/PUT/DELETE /api/contacts/:id`  | Detail (with deals + activity timeline) / update / delete. |
| `GET/POST /api/deals`             | List (filter `?stage=`, `?search=`, paged) / create. |
| `GET/PUT/DELETE /api/deals/:id`   | Detail (stage history + activities) / update / delete. |
| `POST /api/deals/:id/stage`       | Move to `{ stage, note? }`.                         |
| `POST /api/deals/:id/reopen`      | Reopen a terminal deal to `{ stage?, note? }`.      |
| `GET/POST /api/activities`        | The log, newest first (paged) / append an activity. |
| `POST /api/activities/:id/done`   | Toggle a follow-up `{ done }`.                       |
| `GET /api/followups`              | Open (or `?include_done=true`) follow-ups, overdue flagged (paged; `overdue` counts all of them). |
| `GET /api/metrics`                | Derived pipeline metrics (`?from=&to=` for win rate). |
| `GET /api/deals.csv`              | CSV export of every deal.                           |

Paged lists take `?limit=&offset=` and answer their rows under the usual
key plus `total`, `limit` and `offset`: 50 rows by default, at most 200
(**422** beyond, or for a negative or fractional value). `total` counts
every row the filters match, and ties sort by id
(`test/pagination.test.ts`). The board pages each stage's column; its
counts and sums come from `/api/metrics`, over every deal. A company's
detail carries its contacts and deals whole, and the CSV export every deal.

Validation errors are **422** with a `details: [{ field, message }]`
array; missing rows are **404**; lifecycle violations are **409**.

## Configuration

Copy `.env.example` to `.env` (every value has a local-dev default):

| Variable           | Default               | Meaning                                   |
| ------------------ | --------------------- | ----------------------------------------- |
| `PORT`             | `3010`                | API / production server port.             |
| `DATABASE_PATH`    | `./data.db`           | SQLite file (created automatically).      |
| `ADMIN_USERNAME`   | `admin`               | The single staff login.                   |
| `ADMIN_PASSWORD`   | `admin`               | **Change in production.**                 |
| `SESSION_SECRET`   | `dev-secret-change-me`| HMAC secret for the session cookie.       |
| `SESSION_TTL_HOURS`| `12`                  | Session lifetime.                         |
| `COOKIE_SECURE`    | `false`               | Set `true` behind HTTPS.                  |
| `BUSINESS_TIMEZONE`| `Europe/Berlin`       | Zone "today" is read in (follow-ups due / overdue); an unknown zone stops the start. |
| `MCP_ALLOWED` | `true` | `false` forbids switching the MCP server on ([MCP tools](#mcp-tools)) |

People sign in through PS-01 and get a level for this module
([`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md)). Without it there is
the one local admin from the env vars. Either way the signed `HttpOnly` cookie
names a session row in this database, so signing out ends it. No seats to count.

The screens are in English and German, as each reader chooses
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). The module writes no documents
or mails of its own; its notifications follow `DEFAULT_LANGUAGE`. Stage keys, the
deals CSV and the stage history stay as they are; a stage you rename in
`server/pipeline-config.ts` is shown as you wrote it until the catalogue
(`shared/locales/de.ts`) has a German word for it.

## Scripts

| Script            | Does                                                       |
| ----------------- | ---------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch) on `:3010`.                    |
| `npm run dev:web` | Vite dev server on `:5200`, proxying `/api`.               |
| `npm run seed`    | Load the example dataset into `DATABASE_PATH` (idempotent).|
| `npm run build`   | Type-check, compile the server, build the client.          |
| `npm start`       | Run the compiled server (API + built client) on `:3010`.   |
| `npm test`        | Vitest + Supertest suite.                                  |

## Deploy notes

Build, then run one Node process:

```sh
npm run build
ADMIN_PASSWORD=… SESSION_SECRET=$(openssl rand -hex 32) COOKIE_SECURE=true npm start
```

`npm start` serves the built client from `dist/client` and the API from
the same origin, so there is no CORS to configure. Put it behind a
TLS-terminating reverse proxy and set `COOKIE_SECURE=true`. The database
is a single file — back it up by copying it (WAL mode; a plain copy while
stopped is safest).

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: follow-ups due today or overdue wait for their owner; today's are in the morning briefing; a deal handed to someone (`POST /api/deals/:id/owner`, append-only) is told now. Counted from the rows on every request,
told once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

CRM Lite is deliberately small. It does **not** include, and will not
grow:

- AI/LLM anything — no lead scoring, no "smart" suggestions, no chat;
- a local user table, per-record permissions or per-seat billing (people
  with their own levels come from PS-01 — see
  [Users and access levels](#users-and-access-levels) — and are never counted);
- email/calendar sync, IMAP/SMTP, or any outbound integration;
- telemetry, analytics, tracking pixels or crash reporting;
- automation/workflows, web forms, marketing campaigns;
- custom fields, multiple pipelines per workspace, or currency
  conversion (one pipeline, euros as integer cents);
- import wizards or deduplication.

If you need one of those, fork it — the AGPL lets you, and keeps your fork open too.

## MCP tools

AI assistants (Claude, ChatGPT, Copilot Studio) reach this module at
`POST /mcp` once someone with `manage` switches it on in the **AI apps**
screen — off by default; `MCP_ALLOWED=false` forbids it. People connect
with a personal key the admin allows them to create (shown once, stored as
a MAC, at most `edit`, revocable). Each tool calls an existing route with
the person's own session, so it can never do more than they can in the
screen. Protocol and rules: [`server/mcp.ts`](server/mcp.ts),
[`docs/MCP-CONTRACT.md`](../../docs/MCP-CONTRACT.md); tools:
[`server/mcp-tools.ts`](server/mcp-tools.ts).

| Tool | What it does | Route | Level | Kind |
| --- | --- | --- | --- | --- |
| `crm_find_companies` | Companies by name or domain | `GET /api/companies` | `view` | read |
| `crm_find_contacts` | Contacts by name, email or phone, optionally of one company | `GET /api/contacts` | `view` | read |
| `crm_find_deals` | Deals by title or company, optionally one stage | `GET /api/deals` | `view` | read |
| `crm_get_deal` | One deal with owner, stage history and activities | `GET /api/deals/:id` | `view` | read |
| `crm_followups_due` | Open follow-ups, soonest due first | `GET /api/followups` | `view` | read |

Not offered: handing a deal to someone else, deleting, the CSV export.
Activity bodies are marked `source: "external"` — customers may have written them.

## License

AGPL-3.0-or-later © 0815software. See [LICENSE](LICENSE).

## Platform integration (optional)

When `AUDIT_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, this module records key
state changes on [PS-07 Audit Log](../../platform/ps-07-audit-log) via the
shared [`@0815software/platform-clients`](../../platform/clients) package.
Calls are best-effort and opt-in — unset, the module runs standalone. See
`server/platform.ts`.

With `CUSTOMERS_URL` set, a company created here is registered with
[PS-11 Customers](../../platform/ps-11-customers) — the stack's party master
data — and the master `party_id` is stored on the local row. That is what makes a
company in this pipeline the *same* customer the Offers and Invoicing modules
quote and bill, instead of a fourth copy of the name. Unset, the local
`companies` table is the only record and nothing leaves the module.

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:crm-lite:view` | `view` | read everything, change nothing |
| `module:crm-lite:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:crm-lite:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. This module needs no rule beyond the method default and sign-out; the policy is still one file, [`server/access.ts`](./server/access.ts). A refused request answers **403**
`{ error, required, access }`; `GET /api/me` reports the caller's `access`.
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

## Handing a deal to whatever quotes it

`GET /api/deals/:id/transfer`, for a caller with the `transfer` scope, hands a
deal **still in play** to another module as a neutral document transfer
(`shared/transfer.ts`, byte-identical in every module that speaks it). MOD-13
Offers consumes it at `POST /api/offers/import-deal` and produces a draft quote;
the Workspace puts a **QUOTE THIS** button on the deals widget that does exactly
that, as the person who clicked.

Three things this module deliberately does *not* do on the way out:

- **It exports no won or lost deal.** A won deal was generally won *by* a quote,
  and re-quoting it produces a second offer for work already sold; a lost one is
  something the customer said no to. Both are refused with the stage named.
- **It expresses no VAT opinion.** The line carries `vat_rate: 0`, which means
  "this module did not decide" — whether a figure attracts 20 %, 10 % or nothing
  depends on what is being sold, and that judgement belongs to the module with a
  rate on every line and an operator looking at it.
- **It changes nothing.** Exporting is a read. Where a deal sits in the pipeline
  is the salesperson's call, made in this module's own UI.

With `PEER_CALLERS` and `PEER_TOKEN` unset — the standalone default — the endpoint is
closed and a deal never leaves. See
[`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).
