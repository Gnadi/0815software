# MOD-18 · AI Agents

AI agents that do a person's recurring work on the models the company
approved: an agent has a goal, instructions, a model and a schedule; each run
is recorded step by step with what it cost, and ends in a report in the
archive. Plan: [`docs/AI-AGENTS-PLAN.md`](../../docs/AI-AGENTS-PLAN.md).

Part of the [0815software module catalogue](../README.md). AGPL-licensed,
runs on its own, and follows the conventions of every other module: one Node
process, one SQLite file, no external services unless you wire them. Without
PS-04 it runs on a **demo model** that writes a labelled sample answer
without any AI — so it can be tried, never mistaken for the real thing.

## Stack

| Layer   | Choice |
| ------- | ------ |
| API     | Node 22.13+ · Express 5 · TypeScript (strict) |
| Storage | better-sqlite3 (single file) |
| UI      | React 19 · Vite |
| Tests   | Vitest + Supertest |

## Quickstart

```sh
cd modules/mod-18-ai-agents
npm install
npm run dev:api     # API on http://localhost:3018
npm run dev:web     # UI on http://localhost:5188 (proxies /api)
npm test
```

Local dev login: `admin` / `admin`.

## Concepts

- **Agent** — a definition (title, goal, instructions, model, actions,
  budget per run, default schedule) owned by one person, **private** until
  its owner publishes it. Every change is a new **version**.
- **Execution** — one person's use of an agent: their schedule, the version
  they adopted, run with **their** rights. Publishing makes an agent a
  template in the *Company agents* catalogue; using it makes your own
  execution, never a share of the owner's access. When the owner changes the
  agent, users see "new version" and take it when they choose.
- **Action** — a reading tool of a 0815 module, named `<module>.<tool>`
  (`inventory-management.stock_low`). MOD-18 calls the module's own MCP
  server, like Claude or Copilot would, with a **PS-01 delegation** for the
  run's person and only the modules the agent names; the module asks PS-01
  what that person holds now. The admin switches each module's server on
  there.
- **Run** — one execution of an execution: queued by the schedule, by hand or
  as a trial; its steps (each model turn, each action) with tokens and cost.
- **Proposal** — what a run would change (a writing action, e.g.
  `m365.mail_draft`): the agent does not do it, it proposes it, with a
  title and the arguments. Its person reads it under *Proposals*, may
  correct the arguments, and approves — only then is it carried out, with
  their account — or rejects it.
- **Report** — what a run produced, in Markdown. Private to its person until
  they share it with named people or with everyone.

## Data model

- `agents`, `agent_versions` (append-only), `agent_events` (append-only).
- `executions` — one per (agent, person).
- `runs` with `run_events` and `run_steps` (both append-only; the status is
  the newest event, the cost the sum of the steps).
- `run_pauses` — a paused run's conversation and unanswered calls, until it
  goes on (then deleted) or the retention purge.
- `run_causes` — what event started a run (module, action, record, ref);
  `event_subscriptions` — the types subscribed at PS-02 and their secrets.
- `reports` (content never changes) and `report_events` (append-only).
- `execution_files` — "Files": what a person gave their agent to
  upload in its browser; removed by the person or with the execution.
- `run_checks` — a check agent's verdict per step (append-only; the newest
  per step counts), from which the report's protocol is derived.
- `run_files` — what a run's browser downloaded after its person's yes, the
  report's attachments: deleted with the report, purged with the run's
  retention unless the report is kept.
- `proposals` (what was proposed never changes; the approved arguments are
  set once) and `proposal_events` (append-only; the status is the newest).
  What a decision says in words — changed arguments, the action's answer, a
  reason — is in `proposal_contents`, which retention can delete.

## Invariants the tests pin

Numbered as in the plan; 5 and 12 arrive with the connector gateway (PS-05,
phase 2).

1. **A run's cost is derived** — the sum of its steps' cost at the price
   PS-04 charged then, in microcents; shown in cents rounded up. Nothing
   stores a total. *(api: "uses actions, records each step and its cost")*
2. **At most one run per (execution, scheduled time)** — a unique index; a
   second tick or a second process cannot run a slot twice, and an event
   delivered twice runs once (slot `event:<ref>`). Missed slots are
   made up **once**, and a new schedule never makes up runs from before it
   was set. *(api: "the clock runs a due slot once…", "a new schedule never
   makes up runs…")*
3. **No run past its budget** — the run stops as soon as its cost crosses
   `run_budget_cents`, failed with the reason. *(api: "…and stops at the
   run's budget")*
4. **No action the person is not offered** — an agent may only name
   actions the modules list for its author when saved, and a run offers the
   model only what the modules list for the run's person at that moment.
   *(connectors: "refuses an action the person is not offered…")*
5. **No module unless the admin switched it on for agents.** Every module
   is off for agents until someone with `manage` switches it on
   (Connectors → "Modules for agents", `agent_module_history` append-only,
   audited). A module that is off is not offered, not named in a run's
   delegation and not called — switching off counts at a running agent's next
   step. Independent of the module's own MCP switch: both must be on.
   *(connectors: "the admin decides which modules agents may use")*
6. **A run acts with its person's rights now**, never its author's: PS-01 is
   asked before each run; someone who left has their executions paused. A run
   and its steps are its person's alone — `manage` does not read them.
   Others' executions stop when the owner makes the agent private or the
   admin withdraws it. An admin's change to
   somebody's agent waits for its owner to adopt it, like everyone else.
   *(api: "runs with the person's rights now…", "a run is
   its person's alone…", "the admin withdraws a published agent…";
   connectors: "runs an action as the run's person, through a delegation
   naming only that module")*
7. **Nothing changes without its person's approval.** A writing action in
   a run becomes a proposal; the model is told so in the tool's description
   and gets back `waiting_for_approval`. Only the run's person sees it
   (404 for anyone else, `manage` included), approving needs `edit`,
   rejecting only `view`. Approving moves it to `approved` before anything
   is sent, so a second click gets 409 and it is carried out once; it is
   resolved anew for the person at that moment (still approved, their
   account), and PS-05 refuses a writing call unless `approved_by` is the
   person it runs for. A failed one may be corrected and approved again,
   starting from what was sent last. **No answer is not a failure:** a write
   sent without an answer — or cut off by a restart — is `unknown`; approving
   it again needs `repeat` (its person looked), and each proposal's own key
   lets PS-05 carry it out once even when only the answer was lost.
   Undecided ones expire after `RUN_RETENTION_DAYS`. *(proposals: all;
   external: "a writing action becomes a proposal…", "PS-05 refuses a
   write…")*
8. **An agent holds no credentials.** A run's delegation belongs to its
   execution, names only the modules the agent uses, is kept sealed under
   `SESSION_SECRET`, and is replaced (the old one revoked at PS-01) when the
   modules change; the one that lists actions for the form is revoked as
   soon as the list is read. *(connectors: "lists what the modules
   offer…", "runs an action…")*
9. **Nothing is saved that the person did not confirm in the form** — the
   API stores exactly the checked definition it was sent. The interview
   (`server/interview.ts`) only drafts: PS-04 holds the model's answer to a
   schema, then actions the person is not offered are dropped and a
   schedule that does not parse becomes "by hand", each with a note; the
   draft goes into the form, and "Create and try out" saves it privately and
   runs it once as a trial (not notified). With the demo model the interview
   is a fixed script. *(interview: "asks what is open… and saves nothing",
   "holds the model's proposal…")* Goals that decide
   about people at work (applicants, ratings, dismissals) are refused: that is
   high-risk AI under the AI Act. *(api: "refuses a blank goal…")*
10. **History is append-only** — versions, agent events, run events, steps,
   report events, proposals and their events refuse UPDATE/DELETE by
   trigger; a report never changes. The one exception is retention
   (`RUN_RETENTION_DAYS`): it blanks the content of old steps and proposals
   and removes reports nobody kept, and keeps who, when, tokens and cost. *(api: "a run is its events and its steps…", "retention
   blanks…"; proposals: "…lose every word, keeping the record")* PS-04 keeps no second copy: every call says
   `keep_content: false`, and its text is gone there after an hour.
   Every run also says whether it handles data about people — all but reading
   public websites does — so that PS-04 passes over a model the admin did not
   approve for that, also when the usual one is down. *(api: "says of every
   call whether…")*
11. **A missing or failing model fails the run with its reason, never a
   demo answer** — with PS-04 configured the demo model does not exist.
   A model that declines fails the run too, and a report cut off at the
   model's limit is continued up to three times, then handed over marked as
   incomplete — neither passes for a finished one.
   *(api: "a failing model fails the run with its reason…", "fails, with the
   reason, when the model declines…", "continues a report cut off…")*
   An agent names a **model** or a **class** (`tier`: small, medium, large —
   PS-04 `/api/tiers`), never both; a new agent gets the class “small”, which
   is the admin's order with the models on this server first
   (docs/LOCAL-AI.md). With a class PS-04 picks the model and moves to the
   next only when one is unreachable; whatever it refuses fails the run as
   above. A run on a schedule or an event asks as `background`, so on a
   local model it waits behind people asking meanwhile; a run someone
   started asks as `interactive`. For a local model the form suggests at most
   ~8 actions and a nightly schedule. *(api: "names a class instead of a
   model…")*
12. **A run's browser is its person's.** Browser actions (connector
   "Browser", PS-05 → PS-13) that reach a sign-in, a question or a call for
   help make the run **wait** — up to 30 minutes — while its person is told
   at once (PS-03, urgency `now`, a link to `/screens/<id>`). Only that
   person sees the screen, takes over, answers, pauses or stops it; anyone
   else, the admin included, gets 404. What they type goes to the browser
   and is audited nowhere; the run gets the page as it is after they give it
   back, and its browser closes when the run ends. **Nobody answers within 30
   minutes: the run pauses** (status `paused`, not failed) — its browser
   stays open, its place among the parallel runs is free, its person finds it
   in the inbox. Giving the browser back, answering, or "Resume" lets it
   go on where it stopped (same conversation, no new model turn for what was
   done); if the browser closed meanwhile (PS-13's limit), the run fails with
   that reason and the execution runs again from the start. Cancelling a
   paused run closes its browser. *(pause: "keeps its browser and its place…",
   "starts again when the browser is gone…")* When every browser is busy the run waits its turn (up to 30 minutes) instead of telling the model there is none; after that the agent is told to stop and say so, not to find another way. *(browser-wait: "every browser busy")* Giving back with
   "remember" keeps the sign-in for this agent's later runs (cookies only,
   encrypted in PS-05, 30 days at most); the person sees and deletes them
   under "My AI apps"; when PS-01 reports them disabled or erased
   (`identity.person_left` through PS-02, delivered to `/hooks/ps-02`), every
   one of theirs is deleted at PS-05 at once. *(browser: "waits for its person to sign in…"; events: "a person who left")*
   **What the browser downloaded becomes the report's attachment** — only
   after the person's yes (PS-13), taken before the browser closes, checked
   here once more by its bytes against the same short list (PDF, PNG, JPEG,
   CSV, text, XML without DTD, DOCX/XLSX/PPTX without macros), at most 5
   per run. It is served only as a download (`Content-Disposition:
   attachment`, `nosniff`, a sandbox policy, never cached; text as
   `application/octet-stream`), to the run's person and to whoever may see
   the report, and goes with the report. *(run-files: all five)*
   **An upload takes two decisions of the person**: they put the file
   under "Files" for this agent (same short list of kinds, 5 files, 10 MB
   each), and they say yes in the browser to the file and the website each
   time. The model sees `doc-<id>` and the name only; MOD-18 sends the bytes
   to PS-13 (through PS-05) and the action carries PS-13's handle — the file
   never passes the model, and a run reaches only its own execution's files.
   *(uploads: all five; PS-13 "uploads a file its caller handed over only
   after a yes")*
13. **A check's protocol is derived from its verdicts.** A check agent
   (`check: {preview_url, steps}`, "Check an implementation") needs the browser
   with `screenshot`; it is offered the built-in `check.record` and records
   each step as passed, failed or not checkable, a screenshot taken by the
   runner as evidence. The report's "Check protocol" table is built from those
   rows: every planned step appears, one never recorded as "not checked",
   whatever the model's summary says; a step outside the plan is refused.
   The preview must be in the browser approval (`preview_sites`) and in
   PS-13's `BROWSER_PREVIEW_ORIGINS`. *(checks: all five)*

Cron schedules carry their time zone (`CRON_TZ=Europe/Vienna 45 7 * * 1-5`):
7:45 stays 7:45 across summer time, a local time that does not exist is
skipped, one that happens twice runs once (`test/cron.test.ts`). At most one
run every 15 minutes.

**Started by an event** (`{kind: 'event', module, action}`, "On an
event"): when a module records one of the actions in
`shared/events.ts` — a ticket arrives, an invoice is paid, an order is
delivered. The module already reports every write to PS-07; PS-07 forwards it
to PS-02 as `audit.<module>.<action>` with only `{resource, at, ref}`, and
PS-02 delivers it to `/hooks/ps-02` here, for the types an execution waits
for (`server/events.ts` keeps the subscriptions in step on the tick). The
run's goal names the record (`ticket:42`) and nothing else: the agent reads it
with its actions and its person's rights, so it must use an action of that
module. Each delivery is signed with that type's own secret (`subscription.`
+ body, made and kept here); the slot `event:<ref>` runs an event once
however often it arrives; at most 20 runs per execution in 24 hours, then one
failed run says so for the day. The employee directory and time tracking
start no agents: reacting to what a person did at work is monitoring.
*(events: all five; deploy `agent-events.test.ts` holds each action to the
module's code)*

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:ai-agents:view` | `view` | use agents from the catalogue: own schedule, runs, reports, sharing |
| `module:ai-agents:edit` | `edit` | also create, change and publish agents of their own |
| `module:ai-agents:manage` or `platform:admin` | `manage` | also withdraw a published agent, pause anyone's, see every agent, delete any report (without reading it), switch the MCP server on, **set up, approve and withdraw connectors** |

Approving connectors (new ones, new versions, company sign-ins) is **only**
`manage`'s — a decision of the business side, fixed in
`server/connector-admin.ts: CONNECTOR_ACCESS_RULES`, not configurable and not
delegable to `edit`. Anyone with `edit` may request a connector; anyone with
`view` connects their own account to an approved one.

Reads need `view`, any other method needs `edit`, and
[`server/access.ts`](./server/access.ts) names the exceptions (using an agent,
one's own executions, runs and reports → `view`; withdrawing → `manage`).
Which row is whose, [`server/ownership.ts`](./server/ownership.ts) decides:
another person's private agent, run or report answers **404**. A refused request answers **403**;
`GET /api/me` reports the caller's `access`, and the UI hides what they cannot
do. The contract is [`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md).

## Languages

The screens are in English and German; each reader chooses
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). What the module writes itself
follows the company's `DEFAULT_LANGUAGE`: notifications, the names of
screenshots, and in a report the check protocol, the notice that it is
incomplete and the demo model's sample answer. An agent answers in the language
its goal and instructions are written in. Records — the reasons in a run's or a
proposal's history, statuses, verdicts — are kept in English and translated
where a person reads them. *(german: all; checks: "writes the protocol in the
language of the company…")*

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3018` | API port |
| `DATABASE_PATH` | `./data.db` | SQLite file |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin` | local admin login |
| `SESSION_SECRET` | dev default | session HMAC key — **required** in production |
| `SESSION_TTL_HOURS` | `12` | session lifetime |
| `SESSION_REVALIDATE_SECONDS` / `SESSION_REVALIDATE_GRACE_SECONDS` | `60` / `900` | with PS-01: how often a session is checked again there, and how long it outlives a PS-01 that does not answer |
| `IDENTITY_URL` / `IDENTITY_ORG` | — | sign in through PS-01 Identity |
| `MCP_ALLOWED` | `true` | `false` forbids switching the MCP server on |
| `IDENTITY_PERMISSION` | — | legacy: one permission that admits as `manage` |
| `AUDIT_URL` / `PLATFORM_SERVICE_TOKEN` | — | record changes on PS-07 Audit Log, with this module's own token |
| `PEER_TOKEN` | — | what this module presents to other modules; who may ask it is `PEER_CALLERS` (server/peer-callers.ts) |
| `SHELL_ORIGIN` | — | MOD-15/16 shells allowed to embed this module |
| `AI_URL` | — | PS-04: the models the admin approved. Unset → demo model only |
| `AI_TIMEOUT_SECONDS` | `180` | how long one model call through PS-04 may take (10–7200); above PS-04's `PROVIDER_TIMEOUT_SECONDS` — a local model on CPU cores needs minutes (provision sets 660 with `--local-model`) |
| `AGENT_TICK_SECONDS` | `30` | how often the clock looks for due runs |
| `AGENT_MAX_PARALLEL_RUNS` | `10` | runs at once (1–50); the rest wait queued. A run waiting for its person in the browser keeps its place |
| `RUN_RETENTION_DAYS` | `90` | after this, step content is blanked and unkept reports go |
| `DEFAULT_LANGUAGE` | `en` | the company's language (`en`, `de`): see Languages below |
| `NOTIFICATION_URL` | — | PS-03: tell people about failed runs and new reports |
| `INVENTORY_URL` · `INVOICING_URL` · `DIRECTORY_URL` · `PROCUREMENT_URL` · `REPORTING_URL` · `CRM_URL` · `TIME_URL` · `SUPPORT_URL` · `OFFERS_URL` · `SUBSIDIES_URL` · `ORDERS_URL` | — | the modules whose MCP servers agents may use as actions — with PS-01 (`IDENTITY_URL`, `IDENTITY_ORG`, `PLATFORM_SERVICE_TOKEN` granted `delegation`) |
| `MCP_PUBLIC_URL` | — | the stack's one MCP address as AI apps reach it (`…/mcp/stack`); PS-01 must list the same value in `OAUTH_RESOURCES`. Unset → `/mcp/stack` answers 404 |
| `IDENTITY_PUBLIC_URL` | `IDENTITY_URL` | PS-01 as a browser reaches it: where an AI app sends people to sign in |
| `WORKFLOW_URL` · `WORKFLOW_CALLBACK_URL` | — | PS-02, and this module's `/hooks/ps-02` as PS-02 reaches it inside the stack: agents started by an event, and — with `INTEGRATION_URL` — `identity.person_left`, which deletes a leaver's remembered sign-ins at PS-05 (`PLATFORM_SERVICE_TOKEN` granted `subscribe`). Either unset → the form does not offer it and the API refuses it |
| `INTEGRATION_URL` | — | PS-05, the connector gateway: Microsoft 365 and approved MCP servers as actions (`PLATFORM_SERVICE_TOKEN` granted `connectors`). PS-05 must list this module's origin in `GATEWAY_RETURN_ORIGINS`. Unset → modules only |
| `BROWSER_URL` | — | PS-13, the visible browser: the person's live screen (`PLATFORM_SERVICE_TOKEN` granted `watch`). Unset → "Browser" says it is not set up; the browser connector itself runs through PS-05 |

## API

| Method & path | Level | Purpose |
| --- | --- | --- |
| `POST /api/login` · `GET /api/auth-mode` | public | sign in; which credentials apply |
| `GET /api/me` | view | who is signed in, and their `access` |
| `POST /api/interview` | edit | one turn of "New agent" as a conversation: `{messages, model_id?}` → `{reply, done, draft, notes, next_runs, first_agent}`. Proposes the form, saves nothing |
| `GET /api/actions` | view | the actions the modules offer the caller now (`available: false` without PS-01 or module URLs), and which modules did not answer |
| `GET /api/agent-modules` · `PUT /api/agent-modules/:slug` | view · manage | which modules agents may use; switch one on or off `{enabled}` |
| `GET /api/events` | view | what can start an agent here, by module (`available: false` without PS-02) |
| `POST /hooks/ps-02` | signature | PS-02 delivers an event; checked against the type's own secret, queues a run per waiting execution → `{queued, limited}`. No session: the signature is the credential |
| `GET /api/models` | view | the models and classes an agent may use `{models, tiers, demo}` (`demo: true` without PS-04; `tiers` empty then) |
| `GET /api/agents?scope=mine\|catalogue\|all` · `GET /api/agents/:id` | view | own agents; the catalogue; every agent (`manage`) |
| `POST /api/agents` · `PUT /api/agents/:id` | edit | create (with the owner's execution); a new version (owner) |
| `POST /api/agents/:id/publish` · `/unpublish` | edit | in or out of the catalogue (owner) |
| `POST /api/agents/:id/withdraw` | manage | out of the catalogue, with a `reason` the owner reads |
| `POST /api/agents/:id/use` | view | your own execution of a published agent |
| `GET /api/executions` · `PATCH /api/executions/:id` | view | yours, with next and last run and cost this month; `schedule`, `paused`, `adopt_version` |
| `POST /api/executions/:id/run` | view | run now (`{ trial: true }` for a trial) — 202, runs in the background |
| `GET /api/runs` · `GET /api/runs/:id` · `POST /api/runs/:id/cancel` · `POST /api/runs/:id/resume` | view | your runs; one with steps and events; cancel (a paused one too); let a paused one go on |
| `GET /api/proposals?status=&run_id=` · `GET /api/proposals/:id` | view | your proposals, newest first; one with its history |
| `POST /api/proposals/:id/approve` | edit | `{arguments?, repeat?}` — approve, corrected if need be, and carry out at once (yours only) |
| `POST /api/proposals/:id/confirm` | view | `unknown` only: its person checked, it was carried out (yours only) |
| `POST /api/proposals/:id/reject` | view | `{reason?}` — say no (yours only) |
| `GET /api/reports?q=&agent=&mine=` · `GET /api/reports/latest` · `GET /api/reports/:id` | view | search the archive; the newest; one with what changed since the previous |
| `POST /api/reports/:id/share` · `/keep` | view | `private` \| `people` (+ `shared_with`) \| `all`; keep past retention (owner) |
| `DELETE /api/reports/:id` | view | delete (owner, or `manage`) |
| `GET /api/executions/:id/files` · `POST /api/executions/:id/files` `{name, content}` · `DELETE /api/executions/:id/files/:fid` | view · edit · edit | the files this agent may upload (your own execution only; base64, ≤ 10 MB) |
| `GET /api/reports/:id/files/:fid` · `GET /api/runs/:id/files/:fid` | view | a downloaded attachment, as a download — for whoever may see the report; the run's only for its person |
| `GET /api/stack` | view | the stack address: `endpoint`, whether it answers and why not (`blockers`), offered modules, allowed apps; apps that tried (`manage` only) |
| `PUT /api/stack/settings` | manage | `{modules?: [slug] \| null, apps?: [{client_id, name}]}` — which modules are offered, which AI apps may connect |
| `GET /api/stack/connections` · `/all` | view · manage | "My AI apps": the caller's connected apps; everyone's (`manage`) |
| `POST /api/stack/connections/:id/disconnect` | view | "Disconnect": your own connection, or anyone's with `manage` (`server/stack.ts: mayDisconnect`) |
| `GET /api/connectors` | view | connectors: the whole set-up for `manage`; for everyone else what each offers and whether their own account is connected (`available: false` without PS-05) |
| `POST /api/connectors` | edit | request one `{name, kind: mcp\|m365_graph\|web\|browser, template?: workiq, reason}` — never credentials |
| `GET /api/connectors/:id` · `PUT …/settings` · `POST …/discover` · `…/test` · `…/approve` · `…/withdraw` | manage | set up, read the offer, try a reading action, approve one version `{actions: [{name, access, description, reviewed_read?}]}`, withdraw — passed to PS-05 with the caller as actor, and to PS-07 |
| `GET /api/connectors/calls` · `DELETE /api/connectors/:id/accounts/:person` | manage | the call log (no content); remove someone's account |
| `POST /api/connectors/:id/connect` · `DELETE /api/connectors/:id/account` | view | sign in with your own account (`{return_to}` → `authorize_url`); remove it |
| `GET /api/screens` · `GET /api/screens/:id` · `GET …/frame` | view | your agents' browsers (`available: false` without PS-13); one with what it waits for and its history; the live picture (base64 JPEG, never cached) |
| `POST /api/screens/:id/takeover` · `/input` · `/give-back` · `/confirm` · `/pause` · `/resume` · `/stop` | view | yours only: take over `{confirm_site?}`, pass a click, scroll, key or text (not audited), give back `{remember?}`, answer `{approve}`, pause, resume, stop |
| `GET /api/sign-ins` · `DELETE /api/sign-ins/:id` | view | "Saved sign-ins": which of your agents is signed in where and until when (never the cookies); forget one |
| `GET /api/login-sites` · `POST /api/login-sites/block` · `/unblock` | manage | sign-in websites people confirmed for themselves, and blocking one `{host}` (its confirmations go; nobody can confirm it again) — passed to PS-13 with the admin as actor, and to PS-07 |
| `POST /mcp/stack` | OAuth (PS-01) | the stack's one MCP address — see below |
| `GET /.well-known/oauth-protected-resource/mcp/stack` | public | RFC 9728 metadata: this address and PS-01 as its authorization server |
| `GET /api/inbox` | machine token | failed runs, proposals and newer versions waiting for one person |
| `GET /api/summary` | machine token | what a shell shows (`docs/SHELL-CONTRACT.md`) |

## Scripts

`dev:api`, `dev:web`, `seed`, `build`, `start`, `backup`, `test`.

## MCP tools

AI assistants reach this module at `POST /mcp` once the admin switches it on
in the **AI apps** screen (off by default; `MCP_ALLOWED=false` forbids it),
with a personal key the admin allows. Each tool is an existing route, called
with the person's own session. See [`server/mcp.ts`](server/mcp.ts) and
[`docs/MCP-CONTRACT.md`](../../docs/MCP-CONTRACT.md).

| Tool | What it does | Route | Level | Kind |
| --- | --- | --- | --- | --- |
| `agents_mine` | The caller's agents: schedule, next and last run, cost this month | `GET /api/executions` | `view` | read |
| `reports_latest` | The newest report the caller may read, whole | `GET /api/reports/latest` | `view` | read |
| `reports_find` | Search reports by words; titles and ids | `GET /api/reports` | `view` | read |
| `report_get` | One report with what changed since the previous | `GET /api/reports/:id` | `view` | read |

Starting runs and changing agents stay on the screen, where the person sees
cost and schedule.

## One address for the stack — `POST /mcp/stack`

A person connects Claude or ChatGPT **once** and reaches every module the
admin offers (docs/MCP-SERVER-PLAN.md § 4). The app signs the person in at
PS-01 (OAuth 2.1, PKCE, Client ID Metadata Document, consent page) and
gets a token for exactly `MCP_PUBLIC_URL`. On every request MOD-18 asks PS-01
whose token it is and what the person holds now, then calls each module's
own `/mcp` with a PS-01 delegation for that person — the module lists and
answers only what the person may see there, and a module whose admin
switched its server off offers nothing. Reading only; a module that is down
loses its own tools and nothing else. Module tools keep their names (a name
two modules use gets the module's slug in front); three tools are its own:

| Tool | What it does |
| --- | --- |
| `whats_waiting` | Every offered module's inbox for the person, at their level there (`GET /api/inbox`, `PEER_TOKEN`) |
| `search` | One search term through every tool that declares the role `search` (`_meta["stack/roles"]`) |
| `customer_overview` | A customer's name through every tool that declares the role `customer` |

Only the admin (`manage`) decides: the module's MCP switch turns the
address on, **ALLOWED AI APPS** lists the apps that may connect (an app not
on it gets 403 and is shown under "Have tried", to allow with one
click), **OFFERED MODULES** what is offered. Every change goes to the
append-only `stack_settings_history` and PS-07. Each call is logged like a
key's (`mcp_calls`, key `oauth:<connection>`, the app's name) without its
arguments or answer. The module it calls logs the app too: MOD-18 sends
`<app> via MOD-18` as the User-Agent (an agent run sends `MOD-18 AI agents`).
Everyone sees and ends their own connections under
**My AI apps**; the admin sees and ends anyone's.
Pinned in `test/stack.test.ts`; PS-01's half in its `test/authorization.test.ts`.

## Connectors outside the stack — `server/external.ts`, `server/connector-admin.ts`

With `INTEGRATION_URL`, PS-05's connector gateway adds actions next to the
modules': Microsoft 365 (`m365.mail_search`, `m365.calendar_list`,
`m365.files_search` …, through Graph or Work IQ — same names, a run takes the
one the person can use) any remote MCP server the admin approved
(`<name>.<tool>`), and **Web** — `web.web_search` and `web.web_read`, on the
websites the admin's rule allows (all public ones minus a block list, or a
list), and **Browser** — `browser.open`, `read`, `click`, `type`, `select`,
`back`, `request_help` in a real browser in PS-13, with the same rule plus a
login list (invariant 12, `server/screens.ts`, `test/browser.test.ts`
against a real PS-05 and PS-13). A run whose agent also uses any other action holds company data: PS-05
then lets it read only the listed websites and never search, or nothing at
all if the approval says so (`RunContext.companyData`). A search's price goes
into the run's cost. An approved **writing** action is offered too, as a
proposal (invariant 7). What reaches the model is only what `manage` approved,
the text included; PS-05 pins that version and refuses a call the moment a
server changes a tool, marking the connector "Change waits for review".
A run calls with its **person**: their own Microsoft account, signed in once
on "Connectors" — a published agent never borrows its author's. A module's
slug always wins over a connector's name. Tested end to end against a real
PS-05 (`test/external.test.ts`).

## Why a module of its own

PS-04 is a capability without people or screens; PS-05 holds connections, but not
who approved what and which agent may do what. Agents that belong to people,
approvals, schedules, runs and reports belong to no existing module: MOD-11's
tasks are a person's to-dos, not runs on a model, and MOD-08 reports on data, it
carries out no orders.

## Out of scope

- **A "written with AI" line in what a proposal sends** — a person reads,
  changes and approves every mail, and it goes out as theirs. Who wants the line
  puts it into the agent's goal, or into the text when approving
  ([why](../../docs/AI-AGENTS-PLAN.md#datenschutz-und-transparenz)).
- **No decisions about people at work.** Agents do not screen applicants,
  rate staff or propose dismissals — high-risk AI under the AI Act, refused
  at validation.
- **No writes to the 0815 modules yet.** Proposals carry out connector
  actions (Microsoft 365, approved MCP servers); the modules' own writing
  tools come with the MCP plan's M3, and a proposal for one fails with that
  reason until then.
- **No personal keys at the stack address.** It takes PS-01 OAuth tokens
  only; a personal key still works at the module's own `/mcp`. Apps without
  Client ID Metadata Documents (Copilot Studio's manual OAuth) use those.
- **Customers by name, not yet by PS-11 id.** `customer_overview` asks the
  modules for the name; matching on the master record follows with PS-11.
- **No module actions without PS-01.** The 0815 modules are reached only
  through a delegation, so a standalone install has no module actions —
  connectors through PS-05 still work, for the local admin.
- **No browser of its own.** The visible browser is PS-13; this module
  shows it and passes the person's input on, nothing more. Pictures of the
  screen are not kept.
- **No connector of our own making for BMD, SAP or DATEV.** A customer's own
  MCP server for those is approved like any other.
- **No model keys here.** Models, their prices and budgets live in PS-04,
  approved by the admin; MOD-18 only names an approved model by id.
- **No HTML in reports.** A report is shown as text: it was written by a model
  from data anyone could have typed.
- **No generating modules.** Building a new module is programming work for
  `scripts/new-module.mjs`, not an agent's run.

## Platform integration (optional)

Every integration is opt-in and best-effort: unset, the module runs
standalone with no outbound calls. PS-01 Identity for sign-in, access levels
and the check before each run; PS-04 AI Platform for the approved models
(`chat`); PS-05 Integration Hub for connectors (`connectors`); PS-03 Notifications for failed runs and new reports; PS-07 Audit Log
for agents created, changed, published, withdrawn and reports shared or
deleted.

`GET /api/subject-export`, for the operator's token alone, answers what this module
holds about one person ([`docs/SUBJECT-EXPORT.md`](../../docs/SUBJECT-EXPORT.md)); the
rule for each table is in `server/subject-rows.ts`.

## The shell contract — appearing on a dashboard

`GET /api/summary` (machine token) and, with `SHELL_ORIGIN` set, the
handoff routes. See [`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).

## License

AGPL-3.0-or-later © 2026 0815software. See [LICENSE](./LICENSE).
