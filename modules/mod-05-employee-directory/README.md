# MOD-05 · Employee Directory

Org chart, roles, contact data, and department structure. Integrates
with HR onboarding. Part of the [0815software](https://0815software.com)
module catalogue — standard business software, AGPL-licensed, always
free.

Three correctness properties are the point of this module, and the test
suite proves each of them:

1. **The manager graph is a forest.** Every employee has at most one
   manager; nobody can manage themselves, directly or transitively. Any
   assignment that would create a cycle — self-reference, a 2-node
   swap, or a deep chain looping back — is rejected with 422 by a
   transitive walk *inside the write transaction*, so no interleaving
   of requests can corrupt the chart. Roots are simply employees
   without a manager (the org chart supports several).
2. **Employees are never deleted, and whether they still work here is
   derived.** Leaving is a **last working day** on the record; nobody
   stores or flips a status. Up to and including that day (in
   `BUSINESS_TIMEZONE`) the person is `active`, from the next one
   `offboarded`: off the org chart and the default directory view, with
   the record, manager link and department kept for history.
3. **Each last day has a name on it.** Who set it, moved it or took it
   back, and when, is append-only (`employment_events`, held by triggers).

Pinned by `test/api.test.ts` (1), `test/leaving.test.ts` (2 and 3) and
`test/time-tracking.test.ts` (what MOD-11 is told).

## Stack

Deliberately standard and boring (same as MOD-01 … MOD-04):

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | Hand-rolled CSS, no framework                 |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`,
`react-dom`. That's all — fully offline, no CDN, no external services.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-05-employee-directory
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3005
npm run dev:api

# terminal 2 — UI on :5195 (proxies /api to :3005)
npm run dev:web
```

Open http://localhost:5195 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3005
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. The seed contains 5 departments (Platform
nested under Engineering) and 21 employees in a three-level hierarchy
with two org chart roots, a couple of upcoming starters (dates relative
to the seeding day, so the onboarding view always has content), one
offboarded former employee and one who has given notice. No binary database file is committed;
delete `data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

The directory's tables, no stored derived state (private data and change
requests: [Self-service](#self-service)):

```
departments            name, code (unique), parent_id (tree), created_at
employees              name, email (unique, case-insensitive), job_title,
                       department, manager_id (forest), phone, location,
                       start_date, last_day (or none), created_at
onboarding_checklists  employee → account_created, hardware_issued,
                       intro_meeting_booked (three stored booleans)
employment_events      employee, previous, last_day, actor, at — append-only
last_day_reports       employee → what MOD-11 knows of the newest event
```

- **Departments** form a tree via `parent_id`; reparenting a department
  under its own descendant is rejected (422) by the same
  chain-walk-in-transaction technique as the manager forest. A
  department can only be deleted while it is completely empty — no
  employees of *any* status (offboarded employees keep their history)
  and no child departments; otherwise 409.
- **Employees** always belong to a department and optionally report to
  a manager. A CHECK constraint rules out direct self-management; the domain layer
  enforces the rest (cycle-free chart, unique email with a 422 field
  error, active managers only).
- **Derived, never stored:** the status, direct-report counts, the manager
  chain, the org chart tree, and the onboarding window are all computed at
  read time.
- A database from before the last day was asked for gets it from the moment
  somebody was offboarded, read in `BUSINESS_TIMEZONE`; who did it was not
  kept, and the history says so.

## Org chart rules

- The chart shows **active employees only**. Roots are active employees
  with no manager, or whose manager has left — the seed has two.
- Setting a manager that would create a cycle → **422**, checked
  transitively inside the write transaction. The tests prove all three
  shapes: direct self-reference, 2-node cycle, deep transitive cycle.
- An offboarded employee cannot be assigned as a manager (422). Somebody
  with active reports cannot leave today or in the past (409 — reassign
  the reports first), but **may be given a day ahead**: notice is given
  before the successor is known, and the screen says who is left to hand
  over. Whoever is not, stands at the top of the chart from the day after,
  marked *manager left*, and is counted under "Without a manager".
- Reactivating restores somebody; if their old manager left in the
  meantime, the link is cleared and they come back as a root.

## Leaving

*Offboard* asks for the last working day (`server/leaving.ts`): today unless
said otherwise, earlier when it is entered late, ahead when notice was given.
It cannot be before the first day — except for somebody who never came. It can
be corrected later and taken back (*They stay*, *Reactivate*). All of it asks
for `manage`, as MOD-11's own screen does. A day still
ahead is seen by HR (`edit`) and the person only; to colleagues it appears once
it has passed. *Erase person* waits until then, too.

**Telling time tracking.** With `TIME_TRACKING_URL` set, MOD-11 is told the
day, a correction and that somebody stays, so that reminders, flexitime and
leave end there with it (`server/time-tracking.ts`). The person is found by
e-mail address, whatever its case; nobody is created. The person's page shows
HR what became of it:

| State | Means | Next |
| --- | --- | --- |
| told | MOD-11 carries this day | — |
| waits | it did not answer | again every 5 minutes |
| refused | hours or leave are booked after the day (it says until when), or two people carry the address | again every hour for 30 days, or at the button |
| unknown | nobody there carries the address | the same |

The offboarding stands in every case and waits at most three seconds for the
answer. MOD-11 records the change under the person who entered it here, who
needs `manage` in the directory, not in MOD-11 as well. Leave the variable unset
if that is not what you want.

## Onboarding view

"Integrates with HR onboarding" kept honest and small: employees whose
start date falls within the **next 30 days or the last 14 days** appear
in a "starting soon / just started" list, each with a three-item stored
checklist — account created, hardware issued, intro meeting booked.
The window is always computed relative to today; toggling a flag is a
`PATCH` with partial semantics, so flags never reset each other. Real
HRIS integration (Personio, BambooHR, Workday, …) is **out of scope** —
see below.

## Features

- **My Profile** — the signed-in person's own record: work phone, private
  phone and emergency contact changed directly; a new name or private
  address sent to HR; their requests and the history of changes. See
  [Self-service](#self-service).
- **Change requests** — HR's queue (`edit`): approve, or reject with a
  reason. **Private data** on the employee detail, for HR only, with *erase*.
- **Directory** — searchable list (name, email, title) with department,
  location, and status filters; report counts; offboarded rows dimmed.
- **Employee detail** — contact card, manager chain up to the root,
  direct reports, edit, the last working day with its history. See
  [Leaving](#leaving).
- **Departments** — CRUD over the tree with employee/child counts;
  deletion guarded (409) while non-empty.
- **Org chart** — collapsible indented tree per root with department
  badges and report counts.
- **Onboarding** — starting soon / just started with the stored
  checklist flags, toggled inline.
- **CSV export** — RFC-4180 CSV of the directory honouring the active
  filters (`/api/employees/export.csv`).
- **Auth** — a local staff login from env vars, everybody's own with PS-01; signed session
  cookie naming a row in this database, so signing out ends it (HttpOnly, SameSite=Lax,
  optional Secure).
- **Languages** — the screens are in English and German, as each reader
  chooses ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). The module writes no
  documents, mails or notifications of its own. The CSV, stored states and the
  name an erased person is left with stay as they are.

## Configuration

All via environment variables (see [`.env.example`](.env.example)):

| Variable            | Default                | Purpose                             |
| ------------------- | ---------------------- | ----------------------------------- |
| `PORT`              | `3005`                 | API / production server port        |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)     |
| `ADMIN_USERNAME`    | `admin`                | Login user                          |
| `ADMIN_PASSWORD`    | `admin`                | Login password — **change in prod** |
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for the session cookie     |
| `SESSION_TTL_HOURS` | `12`                   | Session lifetime                    |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS             |
| `BUSINESS_TIMEZONE` | `Europe/Berlin`        | Zone "today" is read in (onboarding windows, whether a last day has passed); an unknown zone stops the start |
| `TIME_TRACKING_URL` | —                     | MOD-11: told somebody's last working day. Unset: no call |
| `PEER_TOKEN`        | —                      | What this module presents to MOD-11, whose `PEER_CALLERS` must list it with the scope `employment` |

The server prints a warning on startup while the default password is in
use. The dev server does not load `.env` files by itself — export the
variables in your shell or use `node --env-file`.

## API

All routes under `/api`, JSON in/out, session cookie required except
for `POST /api/login` and `GET /api/health`.

```
POST   /api/login                        {username, password} → session cookie
GET    /api/auth-mode                    local or SSO — which credentials to name
POST   /api/logout
GET    /api/me

GET    /api/departments                  list with parent + derived counts
POST   /api/departments                  {name, code, parent_id?}
GET    /api/departments/:id
PUT    /api/departments/:id              parent cycle → 422
DELETE /api/departments/:id              409 while employees or children exist

GET    /api/employees                    ?search=&department=&location=&status=&limit=&offset=
                                         → {employees, total, limit, offset, today}, by name
GET    /api/employees/options            every active person {id, name, job_title} — the
                                         manager picker (not paged)
GET    /api/employees/export.csv         same filters, every row (not paged), RFC-4180 CSV
POST   /api/employees                    {name, email, job_title, department_id,
                                          manager_id?, phone?, location?, start_date}
GET    /api/employees/:id                detail + manager_chain + reports + onboarding
PUT    /api/employees/:id                manager cycle → 422, duplicate email → 422
POST   /api/employees/:id/offboard       {last_day?}  default today; today or past with active reports → 409  (manage)
PUT    /api/employees/:id/last-day       {last_day}  correct it  (manage)
POST   /api/employees/:id/last-day/tell  ask MOD-11 again now; 501 when it is not wired  (manage)
POST   /api/employees/:id/reactivate     takes the last day back, passed or not; stale manager link is cleared  (manage)
PATCH  /api/employees/:id/onboarding     {account_created?, hardware_issued?,
                                          intro_meeting_booked?} — partial

GET    /api/me/profile                   own record, private data, requests, history  (any level)
PUT    /api/me/profile                   {phone?, private_phone?, emergency_name?, emergency_relation?,
                                          emergency_phone?}  name/address → 422, use a request
POST   /api/me/profile/requests          {field: name|address, value, reason?}  one pending per field
POST   /api/me/profile/requests/:id/withdraw
GET    /api/profile-requests             ?status=pending|approved|rejected|withdrawn&limit=&offset=
                                         → {requests, total, limit, offset}, newest first  (edit)
POST   /api/profile-requests/:id/approve applies the value  (edit; never one's own)
POST   /api/profile-requests/:id/reject  {note}  (edit; never one's own)
GET    /api/employees/:id/private        private data + history  (edit)
PUT    /api/employees/:id/private        {private_phone?, address?, emergency_*?}  (edit)
DELETE /api/employees/:id/private        erase it — after offboarding  (edit)
POST   /api/employees/:id/erase          take the person out, keep the row; only offboarded, for good  (manage)

GET    /api/orgchart                     {roots: [...]} — active employees only
GET    /api/onboarding                   {today, upcoming, recent} — ±30/14-day window
GET    /api/locations                    distinct locations (filter dropdown)
```

The directory and HR's change requests page with `?limit=&offset=`: 50 rows
by default, at most 200 (`422` beyond, or for a negative or fractional
value); `total` counts every row the filters match, and ties sort by id
(`test/pagination.test.ts`). Departments, locations, the org chart and the
onboarding window come whole: they are bounded by the organisation's shape
and a ±30-day window, not by how long the module has been in use.

Validation failures return `422` with `{error, details: [{field,
message}]}`; state conflicts (deleting a non-empty department,
offboarding twice or with active reports) return `409`.

## Scripts

| Script            | What it does                                            |
| ----------------- | ------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch)                             |
| `npm run dev:web` | Vite dev server with `/api` proxy                       |
| `npm run seed`    | Create/seed the SQLite database (skips non-empty DBs)   |
| `npm run build`   | Type-check (client + server) and build both to `dist/`  |
| `npm start`       | Run the production server (serves API + built client)   |
| `npm test`        | Invariant + API tests (Vitest, in-memory SQLite)        |

The tests prove the properties that matter: all three cycle shapes
rejected with 422 (self, 2-node, deep transitive), department-delete
guards (409 for employees and for children), duplicate email 422
(case-insensitive), the last day read in the business time zone and
removing an employee from the chart while the record stays fetchable, manager-chain order up to the root,
the onboarding window computed relative to today (no hardcoded dates),
checklist flags that don't reset each other, valid quoted CSV honouring
filters, and 401 everywhere without a session.

## Deploy notes

This is an *internal* tool — put it behind your VPN or reverse proxy.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`) and `COOKIE_SECURE=true`, and terminate TLS
  in front (Caddy/nginx).
- Not a fit for serverless platforms: SQLite wants a persistent filesystem.

## Out of scope

Kept out deliberately to stay a 2–3 week module — the smallest in the
catalogue so far. If you need any of these, that's commissioned work —
exactly the kind 0815software does:

- **Real HRIS integration** — no Personio/BambooHR/Workday sync, no
  webhooks, no SCIM. "Integrates with HR onboarding" means the built-in
  starting-soon list and checklist; the clean REST API is the hook for
  anything deeper.
- **Self-service beyond contact data** — people keep their phone,
  emergency contact, name and private address current (see
  [Self-service](#self-service)); bank details, tax and social-security
  numbers, documents and a staff-only manager view are not held here.
- **Photos and file uploads** — contact data is text; an avatar/photo
  pipeline (storage, resizing) is an extension.
- **Leave, payroll, and performance** — this is a directory, not an
  HR suite. No absence calendars, salaries, or review cycles.
- **Matrix / dotted-line reporting** — exactly one manager per
  employee; the forest invariant is the point of the module.
- **Employee history timelines** — the current state is stored, and the
  history of the last working day; self-service changes are logged by field
  and person (never values), HR's own edits of title, department or manager
  only as "who changed this record, when" (`GET /api/change-log`).

## MCP tools

AI assistants reach this module through `/mcp` (docs/MCP-CONTRACT.md) with
the signed-in person's own level. Every tool is an existing route.

| Tool | Route | Level | Does |
| --- | --- | --- | --- |
| `people_find` | `GET /api/employees` | `view` | Search the directory by name, e-mail or job title |
| `people_get` | `GET /api/employees/:id` | `view` | One person: work contact, manager chain, direct reports |
| `people_orgchart` | `GET /api/orgchart` | `view` | The reporting lines of current staff as a tree |

Not offered: private data (`/api/employees/:id/private`), profile requests,
the onboarding checklist, and every write. A directory answer travels further
than the screen does, so only what the directory already shows everyone goes
out.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

## Self-service

A person keeps their own record current instead of mailing HR
(`server/profile.ts` — the one place where what may be written depends on
the row, so the rule lives there as named functions):

- **Whose record.** The employee whose email is the signed-in identity,
  case-insensitively. The `/api/me/...` routes carry no id, so nobody can
  aim them at a colleague, and any level may use them — keeping one's own
  phone number current is not editing the directory.
- **Directly**: the work phone (in the directory), the private phone and the
  emergency contact (private). **Through HR** (`edit`): the name — the legal
  identity every other record uses — and the private address, which payroll
  and letters go to. A request holds the proposed value; approving applies
  it, rejecting says why; one pending request per field; nobody decides
  their own.
- **Private stays private.** Private data (`employee_private`) is seen by the
  person and HR, never by colleagues browsing the directory, and is not in
  the CSV export.
- **History without values.** `profile_changes` records which field changed,
  how (themselves, request, HR, erased) and by whom — never what it was or
  became, so the log is not a second copy of private data. PS-07 gets the
  same: field names only.
- **Erasable.** HR erases the private data once nothing needs it (after
  offboarding); a pending or decided address request loses its value too.
- **Offboarded is read-only** for the person.

Pinned by `test/self-service.test.ts` (direct fields and the value-free
log, refused fields, no record and offboarded, request → approve, reject
with a reason, withdraw, never one's own, the same value, private data for
HR only, maintained and erased, `/api/me`).

## Platform integration (optional)

When `AUDIT_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, this module records key
state changes on [PS-07 Audit Log](../../platform/ps-07-audit-log) via the
shared [`@0815software/platform-clients`](../../platform/clients) package.
Calls are best-effort and opt-in — unset, the module runs standalone with no
outbound calls. See `server/platform.ts`. Telling
[MOD-11](../mod-11-time-tracking) a last working day works the same way:
[Leaving](#leaving).

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:employee-directory:view` | `view` | read everything, change nothing |
| `module:employee-directory:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:employee-directory:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. Beyond the method default, [`server/access.ts`](./server/access.ts) lets every level change its *own* record (`/api/me/profile…`) and reserves the change-request queue and private data for `edit`, the last working day and erasing a person for `manage`; whose record and who may decide are [`server/profile.ts`](./server/profile.ts). A refused request answers **403**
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
