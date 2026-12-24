# Access levels — the multi-user contract

*How several people use one module, each with their own login and their own
level. Introduced October 2026; replaces "one staff admin by design".*

## The rule in one paragraph

A module keeps **no user table**. Who a person is and what they may do in a
module are both answered by [PS-01 Identity](../platform/ps-01-identity), as
permissions of the form `module:<slug>:<level>`. The module turns those into
one of three levels when the person signs in, carries the level in its own
session token, and holds **every** `/api` request against one policy file,
`server/access.ts`, before any route runs. Standalone — no PS-01 — the local
admin login exists exactly as before and always manages.

## Levels

| Level | May | Default for |
| --- | --- | --- |
| `view` | read everything the module shows; change nothing | `GET`, `HEAD`, `OPTIONS` |
| `edit` | the day-to-day work: create, update, delete, transition | every other method |
| `manage` | also the actions a module's `access.ts` reserves | — |

Ordered: `manage` ⊃ `edit` ⊃ `view`.

## Permissions in PS-01

| Permission | Grants |
| --- | --- |
| `module:<slug>:<level>` | that level in the module whose registry `slug` is `<slug>` |
| `module:*:<level>` | that level in every module |
| `platform:admin` | `manage` everywhere — what an SSO login required before levels existed |

PS-01 never enforces these — by the architecture rule it knows no module by
name — so they are a **grammar**, not part of its closed catalogue:
`platform/ps-01-identity/shared/module-access.ts`. It stores them on custom
roles, returns them on `POST /api/tokens/verify`, and applies its grant caps
to them with the same implication the modules use (an Administrator holding
`platform:admin` may grant any module level; a principal holding only
`module:crm-lite:view` may not grant `edit`). The modules' copy of the grammar
is `platform/clients/src/access.ts`; `platform/clients/test/access.test.ts`
holds the two to the same answers.

Granting someone `edit` on the CRM:

```sh
# as an Owner or Administrator of the org
curl -s -X POST $IDENTITY_URL/api/roles -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"key":"crm-editor","name":"CRM editor","permissions":["module:crm-lite:edit"]}'
curl -s -X POST $IDENTITY_URL/api/users/$USER_ID/roles -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"role_id": <id from above>}'
```

## Inside a module

Four files, each with one job:

| File | Job |
| --- | --- |
| `server/access.ts` | `MODULE_SLUG` and the rules — the only file to read or change |
| `server/sso.ts` | turns PS-01's permissions into a level at login (`accessLevelFor`); no grant = rejected login |
| `server/auth.ts` | keeps sessions as rows (`openSessions`), the level on each; `requireAuth` enforces the policy; `accessOf(res)` reads it |
| `server/handoff.ts` | a shell names the level (`access`), signed into the ticket; none named = 422 |

## Through a shell

MOD-15 Workspace and MOD-16 Mosaic sign their user into the modules on the
board. They admit anyone PS-01 grants a level on the shell itself, keep the
person's PS-01 permissions from login (`server/grants.ts`, in memory, for the
shell session's lifetime) and pass the level PS-01 grants on **the target**
as `access` on every handoff and session issue — so a person never gets more
in a module through a board than signing into it directly would give them.
No grant on the target: the pane or action is refused. The module's session
vault in MOD-15 keys on the level too, so a session minted at `view` is never
replayed for `edit`.

**Default-deny by method.** A rule is only written where the method default is
wrong — a `POST` that merely reads (`view`), or an action consequential enough
for `manage`:

```ts
export const ACCESS_RULES: readonly AccessRule[] = [
  { method: 'POST', path: '/api/logout', access: 'view' },
  { method: 'POST', path: '/api/payment-runs/:id/submit', access: 'manage' },
];
```

A route added later is protected by the default without anyone remembering to
protect it. `test/access.test.ts` (byte-identical in every module) proves the
default, every rule in both directions, that every rule names a route the
module really has, and that `MODULE_SLUG` is the module's registry slug.

What it cannot see is a rule that is missing. `test/access-levels.txt` lists
every route of the module with the level it asks for (`own`: a route in front
of the session gate that checks its caller itself), and
`test/access-levels.test.ts` asks the real app. A new route, or a rule lost in
a merge, fails there until its level is written down.

**Writes from another site's page.** The session is a cookie, and
`SameSite=Lax` does not keep it off a sibling subdomain (every module of a
stack is the same site) or out of a browser that ignores the attribute. So
`requireAuth` also refuses (403 `Cross-site request refused`) a
`POST`/`PUT`/`PATCH`/`DELETE` whose `Origin` is neither this host nor in
`CORS_ORIGINS`/`SHELL_ORIGIN`, or — with no `Origin` — whose `Sec-Fetch-Site`
is not `same-origin`. A caller with neither header is not a browser (a shell's
server replaying an issued session) and passes. MOD-01, 07 and 09 apply the
same check in their own gates.

**What the module stamps.** The actor (PS-01 email, or the local admin) rides
next to the level and ends up on every audit entry and history row, as before.

**What the frontend sees.** `GET /api/me` (MOD-02: `GET /api/config`) and the
login response report `access`. Each app provides it once at the top
(`src/access.tsx`, a copy-in: `AccessProvider`, `<Can level>`, `useCan`), and
the screens hide what the person cannot do — or, where the control is also the
only display of a state (a ticket's status, a done flag), show it disabled.
Hiding is courtesy, not protection: the server still answers **403**
`{ error: 'Insufficient access', required, access }`.

**Rules that depend on the row.** A level covers routes; "may write THIS row"
cannot be said in `access.ts`. Where a module needs it, the rule is one named
function beside the policy, called by the routes it governs — MOD-11's
`server/ownership.ts` (below `manage`, only your own time) is the pattern;
MOD-05's `server/profile.ts` follows it (the `/api/me/profile` routes act on
the signed-in person's own record only, at any level; nobody decides their own
change request).

## Sessions end when they should

A module session is a row in the module's own `sessions` table; the signed
cookie only names it (`<expiry>.<id>.<mac>`). An unknown or revoked id is a
401, so a session can be taken back:

| Who | How | Route (level) |
| --- | --- | --- |
| the person, this device | sign out | `POST /api/logout` (`view`) |
| the person, every device — their MCP keys here too | sign out everywhere | `POST /api/sessions/sign-out-everywhere` (`view`) |
| a manager | see who is signed in; end someone's sessions and MCP keys | `GET /api/sessions`, `POST /api/sessions/revoke {actor}` (`manage`) |
| the shell | its sign-out frame | `GET /session/logout` revokes the row too |
| PS-01 | the person is disabled, signed out everywhere in PS-01, changed their password, or lost the grant | re-checked, below |

**Re-checked against PS-01.** With SSO configured, a session is asked about
again once `SESSION_REVALIDATE_SECONDS` (default 60) have passed, on the
request that finds it due. A direct login carries the PS-01 token it was
validated with (kept AES-GCM-encrypted under a key derived from
`SESSION_SECRET`, so a database backup hands out no PS-01 credential) and
re-presents it to `POST /api/tokens/verify` — which answers for a disabled
account, a changed `token_version` and the current permissions alike. A
session a shell asked for (handoff, issue) has no PS-01 token here; it is
checked by the person's email against PS-01's directory
(`GET /api/directory/holders`, machine token), which answers for a disabled
account, the grant, and — `signed_out` — the time the person's sessions were
last ended there (password changed, signed out everywhere): a session started
before it is over. "No longer valid" or "no grant" ends the session;
a lower grant lowers it; a higher one never raises it above the level it
started with.

**PS-01 down.** Not answering is not a verdict: the session carries on at its
last known level until `SESSION_REVALIDATE_GRACE_SECONDS` (default 900) after
the last answer, then is refused until PS-01 answers again. The trade-off is
deliberate — a few minutes of identity outage do not sign the whole company
out, and a disabled person keeps access for at most window + grace instead of
the session's whole `SESSION_TTL_HOURS`. Set the grace to 0 to fail closed at
the first unanswered check. Standalone (no SSO) nothing is re-checked: the
local admin's sessions end by signing out or expiring.

Expired rows are pruned when new sessions start. MOD-01, 07 and 09 keep the
same ledger in their own `auth.ts`; their "sign out everywhere" also moves
the account's `token_version`, and in MOD-09 an admin ends someone's sessions
with `POST /api/users/:id/sessions/revoke`.

## Compatibility

- **No `module:` grant anywhere** behaves exactly as before: `platform:admin`
  manages, everyone else is refused at login.
- **`IDENTITY_PERMISSION` set** restores the old rule verbatim: that one
  permission admits, as `manage`.
- **Sessions minted before the session table** (every token that carried the
  actor and level itself) name no row and no longer verify: the upgrade signs
  everyone out once, and `auth.ts` parses the three-part shape only.

## Not yet

- **More per-record rules.** MOD-11 has "own time only", MOD-05 "own record
  only"; others ("only this
  warehouse", "only my tickets") would follow the same pattern when needed.
- **MOD-01, MOD-07, MOD-09** have their own user models (customers, the public
  shop, matter members) and are not part of this contract.

## Who changed what

`server/change-log.ts` sits right behind the session gate of every module with
staff and records each write that went through: person, route, record, names of
the fields sent. `GET /api/change-log?limit&offset&actor&from&to` lists it, newest
first, and the screen *Change log* (`src/components/ChangeLog.tsx`) shows it, for `manage` (MOD-07 and MOD-09, which sign in their own users: for
administrators). A new route is covered without doing anything; one that only calculates —
a preview, a match — is named in the module's `readOnly` list.
