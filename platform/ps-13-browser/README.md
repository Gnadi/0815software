# PS-13 · Browser

A **visible, fenced browser for AI agents** (MOD-18). An agent reads and
clicks through websites the way a person would; its person can watch live,
take over to sign in, and must say yes before anything is sent, downloaded
or paid. Plan and decisions: [`docs/AI-AGENTS-BROWSER.md`](../../docs/AI-AGENTS-BROWSER.md).

Part of the [Platform Services catalog](../README.md). Backend service,
MIT-licensed, self-contained (Express 5 + SQLite; the browser engine is
Chromium, driven through Playwright MCP — see *Dependencies*).

## What it is

- **One session per agent run**, a fresh browser with an empty profile,
  closed when the run ends or after `BROWSER_MAX_MINUTES`. At most
  `BROWSER_MAX_SESSIONS` browsers at once; the next run gets 429 and waits.
- **The agent's side** (scope `sessions`, the connector gateway PS-05):
  open a session for `{ref, person, rule, company_data}` and act on it —
  `open`, `read`, `click`, `type`, `select`, `back`, `request_help`. The
  page comes back as text with element references (`[ref=e12]`), so any
  model with tools can use it.
- **The person's side** (scope `watch`, MOD-18's live view, naming the
  person): the session's state and history, the live picture, take over,
  input, give back, yes/no, pause, resume, stop.

PS-13 knows no module and no agent: it is told who the session's person is
and what the approved rule says. Notifying the person is the caller's job.

## Invariants

1. **Only where the rule allows.** Every document the browser is about to
   load — typed, clicked or redirected — is checked against the rule PS-05
   pinned at approval (`public` minus a block list, or `list`). With company
   data in the run only the listed websites open. Never `localhost`, private
   or internal hosts, IP literals, or anything but http/https.
   *Pinned by* `test/sessions.test.ts` (“opens only where the rule allows”,
   “with company data”).
2. **No secret in the agent's hands.** The agent never types into a
   password or one-time-code field (403, whatever it read somewhere). A
   sign-in, second factor or captcha — detected by the service from the page,
   not reported by the model — stops the agent until its person has taken
   over and given the browser back. *Pinned by* “never lets the agent type a
   password”, “refuses a password field”.
3. **Sign-in only by the run's person, only on the login list.** Anyone
   else — a colleague, the admin — gets 404 for the session. Taking over to
   sign in on a website not on the approval's login list is refused, unless
   the approval allows self-confirmation and the person confirms the real
   address (recorded per person). *Pinned by* “lets only the run's person
   take over”, “refuses a sign-in on a website off the login list”.
4. **A yes before anything leaves.** Sending a form, downloading, paying or
   ordering waits for the person's yes; a yes carries it out exactly once, a
   no tells the agent so. Taking over cannot side-step an open question.
   *Pinned by* “asks before sending, paying or downloading”.
5. **What the person types goes to the browser and nowhere else** — not
   into the history, not to the agent, which sees nothing while the person
   operates it.
6. **History is append-only, the state derived.** `sessions` never
   changes; `session_events` is only inserted into; the state is the newest
   state-bearing event. A restart ends every open session and says so.
   *Pinned by* “closes what a restart left open”.

## API

All routes need `X-Service-Token`; the admin session reaches only health,
readiness and metrics.

| Method & path | Scope | Purpose |
| ------------- | ----- | ------- |
| `POST /api/sessions` | sessions | `{ref, person, rule, company_data}` → the session (the same one again for the same `ref` while open). 429 when all browsers are busy. |
| `GET /api/sessions/:id` | sessions | State and history. |
| `POST /api/sessions/:id/act` | sessions | `{action, arguments}` → `{status: done, text}` · `{status: waiting, wait, reason}` · `{status: declined}`. |
| `GET /api/sessions/:id/waits/:wait?timeout_ms=` | sessions | Long-poll (≤ 25 s) for the person's answer. |
| `DELETE /api/sessions/:id` | sessions | The run is over. |
| `GET /api/people/sessions?person=` | watch | That person's sessions. |
| `GET /api/sessions/:id/view?person=` | watch | State, address, what it waits for, history. |
| `GET /api/sessions/:id/frame?person=` | watch | The live picture: `{frame: base64 JPEG \| null, type}`, never cached. |
| `POST /api/sessions/:id/takeover` | watch | `{person, confirm_site?}` |
| `POST /api/sessions/:id/input` | watch | `{person, event}` — click, scroll, key or text; 409 unless taken over. |
| `POST /api/sessions/:id/give-back` · `confirm` `{approve}` · `pause` · `resume` · `stop` | watch | `{person}` |

Errors: `{ error, details? }`; 422 validation (and what the browser could not
do, so the model can try again), 403 refused by the rule, 404 not found or
someone else's, 409 state conflict, 429 all browsers busy.

## Dependencies

One runtime dependency beyond `express` and `better-sqlite3`, written down
as CLAUDE.md rule 6 asks: **`@playwright/mcp`** (pinned exactly), the
browser engine the plan chose (AI-AGENTS-BROWSER § 6: open source, runs in
the stack, no browser vendor sees the pages). It reads pages as text with
element references and carries out clicks and typing. Writing that from
scratch — accessible-name snapshots, stable references, actionability waits —
would be a browser automation library of our own. The service calls only
`browser_navigate`, `browser_snapshot`, `browser_evaluate` (its own fixed
functions), `browser_click`, `browser_type`, `browser_select_option` and
`browser_navigate_back`.

What must not depend on that tool runs over the service's own DevTools
connection (`server/cdp.ts`, Node's built-in WebSocket): the navigation
guard — Fetch pauses every document in every tab and frame, redirects
included, until the rule says yes — the live picture and the person's input.

The Chromium binary comes from the image (`CHROMIUM_PATH`, or the one
Playwright installed). Running as root, Chromium has no sandbox of its own and
the container is the only fence: run the service as a user.
`test/chromium.test.ts` drives the real browser against a local website and
is skipped where none is installed.

## Data

`sessions` (ref, caller, person, the pinned rule, company data, times),
`session_events` (what happened: opened, visited, refused, action,
needs_person, taken_over, given_back, confirm_asked, confirmed, declined,
paused, resumed, closed — addresses and element labels, never typed text),
`person_login_sites` (websites a person confirmed for signing in). See
[`docs/PII-MAP.md`](../../docs/PII-MAP.md).

## Quickstart

```sh
cd platform/ps-13-browser
npm ci
npm run dev:api     # API on http://localhost:4013
npm test
```

## Out of scope

- Agents, models, notifications — MOD-18 and PS-05 decide; PS-13 only does.
- Uploading files: the agent has none to give (403).
- Shared or persistent profiles: every session starts empty.
