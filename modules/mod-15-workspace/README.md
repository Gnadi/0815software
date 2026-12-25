# MOD-15 · Workspace

One screen for a stack of modules. A per-person, drag-and-drop board of
widgets fed live by the modules a customer licensed, one shared customer/date
context every widget honours, the full module UI embeddable inside the board,
and cross-module actions that run as the person who clicked. Part of the
[0815software](https://0815software.com) module catalogue — standard business
software, AGPL-licensed, always free.

**The Workspace adds no capability to any module and takes none away.** Every
module still installs, runs and ships on its own, exactly as before; every
figure on a board is fetched live from the module that owns it, and this
module stores nothing but layouts.

## Stack

Deliberately standard and boring:

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | hand-rolled CSS, no framework                 |
| Grid     | CSS grid + pointer events, no DnD library     |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`, `react-dom`, and
`@0815software/platform-clients`. That's all.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-15-workspace
npm install

# terminal 1 — API on :3015
npm run dev:api

# terminal 2 — UI on :5205 (proxies /api to :3015)
npm run dev:web
```

Open http://localhost:5205 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3015
```

With nothing else configured it runs standalone: a board with a launcher and
an activity feed, both saying honestly that no modules are wired and no audit
service is configured. It becomes useful when you point it at modules.

## Putting modules on the board

Each module needs two addresses, and they are **not** interchangeable:

| Variable              | Used by                | Example                    |
| --------------------- | ---------------------- | -------------------------- |
| `<MODULE>_URL`        | this server            | `http://offers:3013`       |
| `<MODULE>_PUBLIC_URL` | the operator's browser | `https://offers.acme.example` |

The internal URL is where summaries and session handoffs are fetched from; the
public one is what an iframe's `src` and a deep link must use, because a
browser cannot reach a container name. Setting only the internal one is valid
— that module's figures appear, but it cannot be embedded or linked to.

Every module also needs to know this shell: it lists the SHA-256 of the
shell's `PEER_TOKEN` in its `PEER_CALLERS` with `read,session`, or it answers
no summary at all. Set up by hand, the same `PEER_TOKEN` on both sides does. (`PLATFORM_SERVICE_TOKEN` is
something else — each module's own credential towards the Platform Services.)

```sh
PEER_TOKEN=…
OFFERS_URL=http://offers:3013
OFFERS_PUBLIC_URL=https://offers.acme.example
INVOICING_URL=http://invoicing:3004
INVOICING_PUBLIC_URL=https://invoicing.acme.example
```

`deploy/provision.mjs` writes all of this for a selection that includes this
module, including the matching `SHELL_ORIGIN` on the other side. See
[`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).

## What a module has to do to appear here

Nothing that changes how it behaves on its own. A module joins a board by
serving **`GET /api/summary`** — a neutral shape of figures, short lists and
module-relative paths, guarded by the machine token and closed without one.
The contract is `shared/summary.ts`, byte-identical in every module.

To be *embedded*, a module also sets `SHELL_ORIGIN` to this Workspace's
origin. That one variable swaps its blanket `X-Frame-Options: DENY` for a
`frame-ancestors` naming this shell, and opens two handoff routes. Unset — the
default, and every standalone install — none of it exists.

## Working across modules

- **One context, every widget.** Pick a customer (a PS-11 party, so it means
  the same thing in every module) and a date range once in the bar; every
  widget re-asks its module that question. A module that cannot honour a
  filter says so rather than showing an unfiltered answer as a filtered one.
- **Open a module inside the board.** Its real UI, already signed in, in a
  frame — no second login and no second tab. The module mints its own session
  from a single-use ticket; this Workspace never sees its cookie.
- **Act across modules.** The sales chain is three buttons on the board:

  ```
  MOD-10 deal ──QUOTE THIS──▶ MOD-13 offer ──BILL THIS──▶ MOD-04 invoice
                                    │
                                    └──────PLAN WORK─────▶ MOD-11 project
  ```

  Each one calls the target module's *existing* route with a session belonging
  to whoever clicked, so the draft it creates names that person in the target's
  own history — the shell has no privilege of its own, and no module grew an
  endpoint for the board's benefit. Every import is idempotent, because a
  button is exactly the thing people click twice.

  What is missing is deliberate: there is no deal → invoice button, because
  MOD-04 refuses to bill a pipeline guess, and no deal → project button,
  because MOD-11 refuses to staff work nobody has agreed to buy.
- **One activity feed.** Read from PS-07 Audit Log, which every module already
  writes to.

Three modules are deliberately **not** embeddable: MOD-01 Customer Portal,
MOD-07 Storefront and MOD-09 Document Management authenticate their own end
users — portal customers, shop guests, matter users — so a staff shell has no
identity to assert in them. They contribute widgets and open in a new tab.

## Boards

Boards are **per person**, keyed by the signed-in identity. With SSO
configured that is the PS-01 user, so colleagues sharing a stack keep separate
layouts; standalone, everyone shares the local admin account and therefore one
set of boards. A board belonging to someone else answers `404`, the same as
one that never existed.

Without `IDENTITY_URL`, the board says so above the canvas rather than letting
you discover it: one account means one set of boards, one context selection,
and every cross-module action recorded under that account in the module it
touched. Nothing is broken by it — the isolation is real code either way — but
it is not what "per person" implies, so it is stated instead of assumed.

Drag a widget by its header, resize it from the corner — or, by keyboard, focus
its title: arrow keys move it, Shift and arrow keys resize it. ✕ removes it at
once, and UNDO puts it back where it was for twelve seconds. Then add with **ADD
WIDGET** — which lists what the peers actually offered on the last refresh, so
a module that adds a tile in a new version appears here without this module
changing. Widgets may overlap: the grid never moves something you did not
touch.

**Languages.** The screens are in English and German, chosen in the bar or
under ACCOUNT ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). Every module follows:
it is opened with `?lang=`, and its summary and inbox are asked for in the same
language (`test/reader-language.test.ts`).
The Workspace writes no documents or mails of its own. A board's name stays as it was
typed.

## An app of its own

The Workspace installs as an app — "Install" in a desktop browser, "Add to
Home Screen" on a phone — with its own icon and window. The service worker is
the catalogue's copy-in (`src/pwa/`, `scripts/pwa-plugin.mjs`) and keeps the
app only: a figure on a board is still one the module produced just now. See
[`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md), section 5.

- **On a phone** the widgets stand one below the other, and an opened module
  fills the screen.
- **The camera works in an opened module.** The frame grants the camera, the
  clipboard and full screen (`src/frame.ts`); the module still asks.
- **Without a connection** the Workspace opens, says that the figures need the
  connection, and offers the modules that work offline (registry:
  `installable`) — opened from the browser's copy. It starts again on its own
  when the connection returns.
- **Signing out signs out of every module too**, through each one's
  `GET /session/logout` in a hidden frame, then ends its own session.

## What it stores

Layouts, and nothing else:

- `boards` — name, position, owner
- `widgets` — which module and key a widget shows, and where it sits
- `preferences` — the active board and the context bar's selection

There is deliberately **no cache of peer data**. It would make the board fast
and wrong, and "wrong but fast" is not a trade a dashboard gets to make. It
also means losing this file costs a layout, never a record.

An open board re-asks every module once a minute, and pauses while its tab is
hidden. Simultaneous refreshes for the same customer and date range share one
round of requests per module — deduplication of a call already in flight, not a
cache: nothing survives the request, so every figure is still one the owning
module produced just then.

## Platform integration

Opt-in and best-effort, like every module in the catalogue:

- **PS-01 Identity** — `IDENTITY_URL` + `IDENTITY_ORG`: PS-01 validates the
  login and this module issues its own session carrying that identity. It is
  what makes boards per person and what puts a real name on cross-module
  actions. Configured, this module's own `admin` credentials stop working, so
  the login form asks the server which ones to name (`GET /api/auth-mode`)
  rather than advertising a password that cannot work.
- **PS-07 Audit Log** — `AUDIT_URL`: the activity feed, and where this module
  records the actions a board performs.
- **PS-11 Customers** — `CUSTOMERS_URL`: the context bar's customer picker.

Unset, each degrades to nothing and the board keeps working.

## API

All routes under `/api`, JSON in/out, session cookie required except where
noted. Every board route is scoped to the signed-in person: another person's
board answers 404. Routes that only change the person's own layout need `view`
(`server/access.ts`).

```
GET    /api/health                     no session
GET    /api/ready                      no session
GET    /api/auth-mode                  no session — local or SSO, which credentials to name
POST   /api/login                      {username, password, otp?} → session cookie
POST   /api/logout
GET    /api/me                         {username, access}
GET    /api/catalogue                  the modules in this stack, their status, the actions offered
GET    /api/boards                     → {boards, preferences}; creates a first board
POST   /api/boards                     {name} → 201
GET    /api/boards/:id                 the board and its widgets
PUT    /api/boards/:id                 {name}
DELETE /api/boards/:id
POST   /api/boards/:id/active          remember it as the board to open
POST   /api/boards/:id/widgets         {kind, module_id, widget_key, x?, y?, w?, h?} → 201
DELETE /api/boards/:id/widgets/:widgetId
PUT    /api/boards/:id/layout          {widgets: [{id, x, y, w, h}]}
PUT    /api/context                    {party?, party_name?, from?, to?} — 422 on a bad date or range
GET    /api/parties                    ?q= — PS-11 parties for the context bar, {parties, configured}; 403 without a level on MOD-04, 10 or 13
GET    /api/summaries?lang=            every module's summary under the person's context, in the reader's language; a module PS-01 grants them nothing on answers `ok: false` and is not asked
GET    /api/activity                   {events, configured, readable} — PS-07, read as the person
GET    /api/embed/:moduleId            ?path= → {url} a single-use signed-in URL; 409 if no level there
POST   /api/actions/:id                {item_id} — runs a cross-module action as the person
```

With `SHELL_ORIGIN` set (another shell may frame this one), it also serves the copy-in handoff routes: `POST /api/session/handoff`,
`POST /api/session/issue` (both need `X-Service-Token`), and the navigations
`GET /session/handoff?ticket=` and `GET /session/logout`, outside `/api`.

The person's own corner (`server/account.ts`, the same file in MOD-15 and
MOD-16). Account calls go to PS-01 with the person's own PS-01 token, so PS-01
decides; with local sign-in they answer 409. Notification calls go to PS-03.

```
GET    /api/account                    the PS-01 account: second factor, admin?
POST   /api/account/mfa/setup          {current_password} → the secret to enrol
POST   /api/account/mfa/confirm        {otp} → recovery codes
POST   /api/account/mfa/disable        {current_password, otp}
POST   /api/account/mfa/recovery-codes {current_password, otp} → new codes
POST   /api/account/password           {current_password, new_password}
POST   /api/account/sessions/revoke    {keep_endpoint?} — sign out everywhere, drop other devices' push
GET    /api/admin/users                PS-01 admin only: the people in the org
POST   /api/admin/users/:id/mfa/reset
POST   /api/admin/users/:id/sessions/revoke
PUT    /api/admin/policy               the organization's sign-in policy
GET    /api/admin/notify-settings      the stack's notification defaults
PUT    /api/admin/notify-settings
GET    /api/notify/config              {available, public_key} — whether push is offered
GET    /api/notify/prefs               briefing and wrap-up times, quiet hours, lock screen
PUT    /api/notify/prefs               {prefs}
GET    /api/notify/devices
POST   /api/notify/devices             register this device for push
POST   /api/notify/devices/remove
GET    /api/notifications              ?limit=&offset= — one PS-03 page
GET    /api/inbox?lang=                what waits for me, across every module, in the reader's language
GET    /api/inbox/count                the badge's number
```

`GET /api/subject-export`, for the operator's token alone, answers what this module
holds about one person ([`docs/SUBJECT-EXPORT.md`](../../docs/SUBJECT-EXPORT.md)); the
rule for each table is in `server/subject-rows.ts`.

## Out of scope

- **Data of its own.** The Workspace stores layouts and nothing else — no
  cache of figures, no copy of a record. A figure on a board is always the
  owning module's answer of the moment.
- **Doing what a module does.** A widget shows a module's summary; working on
  a record happens in the module, opened in a frame, or through an action the
  module declared. The Workspace adds no capability to any module.
- **Deciding who may do what.** The level in each module is PS-01's; the
  shell passes it on and the module enforces it.
- **Shared boards.** Boards are per person; a team board is not offered.
- **Modules outside the stack.** Only peers named in the stack's
  configuration appear; there is no marketplace or discovery.

## Tests

```sh
npm test
```

The suites worth knowing about: `test/peers.test.ts` covers what the board
does when a module is down, slow, older than the contract, or claiming to be
something else — one sick module must cost one widget, never the board — and
`test/boards.test.ts` covers layout isolation between people.
`deploy/test/pwa.test.ts` keeps the app installable: the copy-in unchanged,
the manifest, the frame's permissions, and the sign-out served by every module
it can open.

## Licence

AGPL-3.0-or-later. See [LICENSE](./LICENSE).

## Users and access levels

Standalone, the shell has one login — the local admin — and it opens every
module at `manage`, as before. With PS-01 Identity wired (`IDENTITY_URL` +
`IDENTITY_ORG`), people sign in as themselves; `module:workspace:view` (or any
higher level, `module:*:…`, or `platform:admin`) lets them in. Boards are
personal, so `view` is enough to arrange your own.

What a board does in OTHER modules is decided by those modules. At login the
shell keeps the person's PS-01 permissions ([`server/grants.ts`](./server/grants.ts),
in memory, for the length of the shell session) and, whenever it signs them
into a module, passes the level PS-01 grants on THAT module — never the
shell's own. A module PS-01 grants nothing on is refused ("no access to this
module") instead of opened at a default; after a restart or logout the shell
asks the person to sign in again. Run module versions that accept the
`access` field on the handoff (October 2026 or later) before admitting
non-administrators. The contract is in
[`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md).
