# The MCP Contract: `/mcp`, `server/mcp-tools.ts` and the AI apps screen

*How AI assistants — Claude, ChatGPT, Microsoft Copilot through Copilot
Studio — reach a module. Decided December 2026; plan and research in
[`MCP-SERVER-PLAN.md`](./MCP-SERVER-PLAN.md). Built: personal keys and
reading tools in MOD-03, 04, 05, 06, 08, 10, 11, 12, 13, 14 and 17. MOD-09
signs in its own users and has no levels; it gets an endpoint of its own
later (plan, M3).*

## The stance

**A tool is a route the person could already call. Nothing else.**

An assistant gets no capability a person does not have in the screen: every
tool names an existing route of the module, and a call is replayed through
the module's own HTTP stack with a session of the person whose key it is —
`server/auth.ts` and `server/access.ts` judge it exactly as they judge a
click. There is no second door, no service account, no token passed on.

And it is **off until the admin switches it on.** A fresh install answers
`404` at `/mcp`. Only someone with `manage` switches the server on, allows
personal keys and switches write tools on — in the module's **AI apps**
screen, each change in the module's append-only `mcp_settings_history` and
on PS-07. The operator keeps a brake: `MCP_ALLOWED=false` forbids switching
it on at all.

## 1. What a module carries

| File | Kind | What |
| --- | --- | --- |
| `server/mcp.ts` | copy-in (`GUARDED`) | the protocol, keys, the call log, the screen routes, the catalogue rules |
| `src/components/AiApps.tsx` | copy-in (`GUARDED`) | the AI apps screen |
| `test/mcp.test.ts` | copy-in (`GUARDED`) | the suite: catalogue, switching on, keys, protocol, every tool |
| `server/mcp-tools.ts` | the module's own | `MCP_SERVER` (name, instructions) and `MCP_TOOLS` |
| `test/fixture.ts` | the module's own | `mcpActor`: whose key the suite calls each example with |

Wiring, in the module's own files: `server/access.ts` spreads
`MCP_ACCESS_RULES`; `server/app.ts` calls `mountMcp(app, …)` right after the
session gate; `server/config.ts` reads `MCP_ALLOWED` (and the registry
declares it); the screen is a nav entry "AI apps"; the README has a section
`## MCP tools`.

## 2. A tool

```ts
{
  name: 'billing_find_invoices',          // snake_case, area prefix
  title: 'Rechnungen suchen',             // for people
  description: 'Search outgoing invoices…', // for the model, English
  route: 'GET /api/invoices',             // an existing route
  inputSchema: { type: 'object', … },     // checked before the call
  outputSchema: { type: 'object', … },    // the suite holds answers to it
  example: { status: 'sent' },            // works against the demo data
  request: (args) => ({ query: { … } }),  // arguments → route request
  result: (data, { origin }) => ({ … }),  // route answer → what the model needs
  roles: ['search', 'customer'],          // optional: what the stack may ask it
}
```

- **The level is never declared.** It is what `access.ts` says about the
  route (`levelOfTool`). `readOnlyHint` is true exactly when that is `view`.
- **A route needing more than `view` is a write tool.** It is listed only
  once the admin switches it on by name, and only ever drafts (phase M3).
- **A route needing `manage`, or on the deny list, cannot be a tool**
  (`DENIED_ROUTE`: issuing, sending, paying, deleting, sessions, users,
  rights, settings, keys, sign-in, bulk export). The module refuses to
  start with such a tool, and the suite fails.
- **Few, task-shaped tools**, not one per route. Lists page by `cursor`
  (20 rows, at most 50). Money comes as `{ cents, text }` (`money()`), so
  an assistant never rounds or formats. Text a customer or requester wrote
  is marked `source: "external"`. Credentials a route returns (an offer's
  public token) are never passed on.
- **Roles** let MOD-18's one address for the stack (§ 6 of the plan) use a
  tool without knowing the module: `search` — the stack's `search` asks it
  `{ query }`; `customer` — `customer_overview` asks it a customer's name
  as `{ query }`. A tool with a role takes `query: string` and reads only;
  `tools/list` names its roles in `_meta["stack/roles"]`.

## 3. Keys

A person creates a key in the AI apps screen — only once the admin has
switched personal keys on, because a key works with any app and so bypasses
any list of allowed apps.

- `mcp.<id>.<secret>`, shown once; only `hmac('mcp-key.' + …)` under
  `SESSION_SECRET` is stored (its own MAC domain).
- Scope `view` or `edit`, never above the person's own level, never
  `manage`; 1–365 days; revocable by its owner or an admin.
- With PS-01 the person's level is asked again like a session's
  (`SESSION_REVALIDATE_SECONDS`, `…_GRACE_SECONDS`): a lowered grant lowers
  the key, a disabled person's keys are revoked (`revoked_by = 'ps-01'`), and so are
  those made before the person changed their password or signed out everywhere
  — there, or here in the module.
- Sent as `Authorization: Bearer <key>` (or `X-Api-Key`).

**Delegations** are how MOD-18's agents arrive (AI-AGENTS-PLAN § 8): PS-01
issues `dlg.<id>.<secret>` to MOD-18 for one person and named modules, and
the endpoint asks PS-01 on every request (`POST /api/delegations/verify`, via
`sso.ts`) who it stands for and what that person holds NOW. A delegation has
no level of its own, works only at `view` (writing waits for proposals a
person approves), needs PS-01, and needs the server switched on — but not
personal keys. Calls are logged with `key_id = dlg:<id>`. MOD-18 asks for a delegation only for modules its admin switched on
for agents (its "Module für Agenten"); every module starts off there.

OAuth 2.1 through PS-01 (for ChatGPT, and as the better way for all) is
phase M2; the stack-wide address in MOD-18 likewise.

## 4. The endpoint

`POST /mcp`, MCP Streamable HTTP answered as plain JSON — stateless, no SSE
stream, no `Mcp-Session-Id`. Protocol revisions `2026-07-28`, `2025-11-25`,
`2025-06-18`, `2025-03-26`; a client's own is echoed when listed.

- `initialize`, `ping`, `tools/list`, `tools/call`; notifications → `202`;
  batches → `400`; anything else → `-32601`. `GET`/`DELETE` → `405`.
- No key, a bad, expired or revoked one → `401` with `WWW-Authenticate`.
- A request with an `Origin` header → `403`: no browser page talks to it.
- Calls per key and minute, set by the admin (default 60) → `429`.
- Each call is logged — who, key, client, tool, status, duration — **never
  arguments or answers**; kept 90 days; the admin sees the latest 200.
  "Client" is the caller's `User-Agent`, so a caller names itself there:
  MOD-18 sends `MOD-18 AI agents` for an agent run and `<app> via MOD-18`
  for an app on its stack address (Node's fetch would otherwise log `node`).

## 5. Invariants (each pinned in `test/mcp.test.ts`)

1. Not switched on, or `MCP_ALLOWED=false` → `/mcp` answers 404.
2. Every tool names a route the app serves, passes `catalogueProblems`, and
   is listed in the README's `## MCP tools` with its route and level.
3. `tools/list` shows only tools within the key's level, write tools only
   when switched on; `readOnlyHint` follows the policy.
4. Every tool answers its example against the demo data, as its
   `outputSchema` says.
5. Switching on, allowing keys, write tools, everyone's keys and the call
   log need `manage`; a key never exceeds its person's level.
6. A key is stored only as a MAC; revoked, expired, disallowed → 401.
7. A person PS-01 says is gone loses their keys.
8. The call log holds no arguments and no answers.
