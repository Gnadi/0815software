# MOD-16 · Mosaic

The modules themselves, tiled. Every pane is a **whole module** running in its
own process, drawn into a frame and already signed in — arranged on a
drag-and-drop grid you control. No widgets, no summaries, no second
implementation of anything. Part of the
[0815software](https://0815software.com) module catalogue — standard business
software, AGPL-licensed, always free.

**Mosaic adds no capability to any module and takes none away.** Every module
still installs, runs and ships on its own; this one stores nothing but which
module sits where.

## Mosaic or Workspace?

Both are shells over the same catalogue, and a stack can run both — they are
not alternatives.

| | [MOD-15 Workspace](../mod-15-workspace) | MOD-16 Mosaic |
| --- | --- | --- |
| A panel is | a widget: one figure, or a short list | the module itself, whole |
| Data comes from | `GET /api/summary` on each module | the module, rendering itself |
| You get | one customer filter across everything, an activity feed, cross-module buttons | the real UI, with everything it can do |
| Good for | watching a business at a glance | working in several modules at once |

Put another way: the Workspace **summarises** the modules; Mosaic **runs** them
side by side. If you want to read this month's overdue invoices, use the
Workspace. If you want the Invoicing app open next to the Offers app while you
work, use Mosaic.

## Stack

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | hand-rolled CSS, no framework                 |
| Grid     | CSS grid + pointer events, no DnD library     |
| Tests    | Vitest + Supertest                            |

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-16-mosaic
npm install

npm run dev:api      # API on :3016
npm run dev:web      # UI on :5206 (proxies /api to :3016)
```

Sign in with **admin / admin** locally. With nothing else configured you get an
empty board and a picker that says honestly that nothing can be tiled yet.

## Putting a module on a board

A pane needs **three** things, and all three are the operator's to set:

| What | Where | Why |
| --- | --- | --- |
| `<MODULE>_URL` | here | this server asks the module for a ticket |
| `<MODULE>_PUBLIC_URL` | here | the browser loads the frame from it — a container name will not resolve |
| `SHELL_ORIGIN` | on **that module** | its `frame-ancestors` must name this origin, or the browser refuses the frame |

```sh
PEER_TOKEN=…   # this shell's token; each pane's module lists its SHA-256 in PEER_CALLERS with `read,session`
OFFERS_URL=http://offers:3013
OFFERS_PUBLIC_URL=https://offers.acme.example
```

…and on MOD-13 itself, `SHELL_ORIGIN=https://mosaic.acme.example`. It is a
comma-separated list, so a stack running both shells names both.

`deploy/provision.mjs` writes all of it for a selection that includes this
module. See [`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).

## Already signed in

A pane does not show a login form. When it opens, this module asks the target
for a **single-use, 30-second ticket**; the browser lands on that module's
`/session/handoff`, and the module mints **its own** session for the person at
the keyboard, sets its own cookie and redirects.

Mosaic never sees that cookie and holds no credential for anybody. The module
stays the sole authority over its own sessions — only the assertion of *who* is
delegated, and only because the operator named this origin in `SHELL_ORIGIN`.

Because the ticket redeems once, a pane fetches its URL **once** and holds it.
Reloading a pane asks for a fresh ticket; there is a button for it.

An inbox entry or a tapped notification opens its record over the board, in a
frame of its own: the module's pane may hold unfinished work, and it stays as it
is. Closing it, or Back, leads to the board again.

## What cannot be tiled

**MOD-01 Customer Portal, MOD-07 Storefront and MOD-09 Document Management.**
They authenticate their own end users — portal customers, shop guests, matter
users — so a staff shell has no identity to assert in them, and a frame would
show a login nobody here can fill. The picker lists them as unavailable and the
API refuses them; hiding them without saying why is how someone spends an
afternoon checking URLs.

MOD-15 Workspace **can** be tiled: from here it is a module like any other.
This module cannot tile itself, which is a recursion with no bottom.

## Boards

Boards are **per person**, keyed by the signed-in identity — the PS-01 user
with SSO configured, the local admin otherwise. A board belonging to somebody
else answers `404`, the same as one that never existed. Without an identity
provider everyone shares one account, and the board says so above the grid
rather than letting you find out.

Drag a pane by its header, resize from the corner — or, by keyboard, focus its
title: arrow keys move it, Shift and arrow keys resize it. ✕ removes it at once,
and UNDO puts it back where it was for twelve seconds. Then add with **ADD PANE**. Panes
may overlap: the grid never moves something you did not touch. The minimum size
is a quarter of the width — narrower than that, a real application is unusable
rather than merely small.

**Languages.** The screens are in English and German, chosen in the bar or
under ACCOUNT ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). Every pane follows:
its module is opened with `?lang=`, and the inboxes are asked for in the same
language (`test/reader-language.test.ts`).
Mosaic writes no documents or mails of its own. A board's name stays as it was
typed.

## An app of its own

Mosaic installs as an app — "Install" in a desktop browser, "Add to Home
Screen" on a phone — with its own icon and window, and the modules live inside
it. The service worker is the catalogue's copy-in (`src/pwa/`,
`scripts/pwa-plugin.mjs`) and keeps the app only, never an answer from
`/api`. See [`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md), section 5.

- **On a phone** a board is one module at a time, full screen, with a bar at
  the bottom to switch. Every pane stays open behind the one on screen, so
  switching keeps each module where it was.
- **The camera works in a pane.** Every frame grants the camera, the clipboard
  and full screen (`src/frame.ts`) — a receipt's code in MOD-11, a barcode —
  and the module still asks the person.
- **Without a connection** Mosaic opens with the last arrangement kept on this
  device. A pane of a module that is `installable` (registry) opens from the
  browser's copy — MOD-11 records expenses there and sends them when the
  connection is back; every other pane says it needs the connection. The
  arrangement cannot be changed offline, and the board starts again on its own
  when the connection returns.
- **Signing out signs out of every module too.** Mosaic loads each framable
  module's `GET /session/logout` in a hidden frame — the module ends its own
  session and drops what it kept in this browser — then ends its own. A shared
  phone keeps nothing of the last person.

## What it stores

Which module sits where, and nothing else:

- `boards` — name, position, owner
- `panes` — module id and placement
- `preferences` — the active board

There is nothing to cache: a pane is not a rendering of a module's data, it *is*
the module. Losing this file costs an arrangement, never a record. The
installed app keeps a copy of the catalogue and the arrangement in the
browser, to open offline; signing out removes it.

## Platform integration

- **PS-01 Identity** — `IDENTITY_URL` + `IDENTITY_ORG`: makes boards per person
  and puts a real name in each module's own history when a pane opens.
- **PS-07 Audit Log** — `AUDIT_URL`: records how a screen came to look the way
  it does. Written only; this module reads nothing back.

PS-11 is deliberately absent: there is no shared filter here to narrow, because
each pane is the module's own UI with its own filters.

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
GET    /api/catalogue                  {modules, identity_configured}
GET    /api/boards                     → {boards, preferences}; creates a first board
POST   /api/boards                     {name} → 201
GET    /api/boards/:id                 the board and its panes
PUT    /api/boards/:id                 {name}
DELETE /api/boards/:id
POST   /api/boards/:id/active          remember it as the board to open
POST   /api/boards/:id/panes           {module_id, x?, y?, w?, h?} → 201; placed beside the others if no x/y
DELETE /api/boards/:id/panes/:paneId
PUT    /api/boards/:id/layout          {panes: [{id, x, y, w, h}]}
GET    /api/embed/:moduleId            ?path= → {url} a single-use signed-in URL; 409 if no level there
```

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

- **Widgets, summaries or a context filter.** That is MOD-15 Workspace; a
  pane here is always the whole module.
- **Data of its own.** Mosaic stores which module sits where, and nothing a
  module shows.
- **Modules that cannot be framed.** A module that refuses this shell's
  origin (`SHELL_ORIGIN`) cannot be tiled — see "What cannot be tiled".
- **Deciding who may do what.** The level in each module is PS-01's; Mosaic
  passes it on and the module enforces it.
- **Shared boards.** Boards are per person.

## Tests

```sh
npm test
```

`test/panes.test.ts` covers what may go on a board and what may not, the
handoff, and that two people never see each other's arrangement.
`deploy/test/pwa.test.ts` keeps the app installable: the copy-in unchanged,
the manifest, the frames' permissions, and the sign-out served by every
module a pane can hold.

## Licence

AGPL-3.0-or-later. See [LICENSE](./LICENSE).

## Users and access levels

Standalone, the shell has one login — the local admin — and it opens every
module at `manage`, as before. With PS-01 Identity wired (`IDENTITY_URL` +
`IDENTITY_ORG`), people sign in as themselves; `module:mosaic:view` (or any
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
