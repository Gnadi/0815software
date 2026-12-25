# PS-13 · Browser

A **visible, fenced browser for AI agents** (MOD-18). An agent reads and
clicks through websites the way a person would; its person can watch live,
take over to sign in, and must say yes before anything is sent, downloaded
or paid. Plan and decisions: [`docs/AI-AGENTS-BROWSER.md`](../../docs/AI-AGENTS-BROWSER.md).

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite; the browser engine is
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
   A browser that is **signed in** — a remembered sign-in was loaded, or its
   person was at a sign-in page — holds what is behind that sign-in, whatever
   the run itself reads. Beyond the listed websites, the login list, the
   websites it is signed in at and those its person went to themselves, it
   opens another one only after a yes to the whole address; a click or
   redirect there is held back. *Pinned by* `test/sessions.test.ts` (“opens
   only where the rule allows”, “with company data”, “a browser that is
   signed in”).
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
   address (recorded per person). The page is looked at again before every
   key and text they type, frames of other websites included, whatever they
   took over for: one that asks for a password by then is refused the same
   way. A host the administration blocked is out before any list — no taking
   over, no typing, no remembered sign-in. *Pinned by* “lets only the run's
   person take over”, “refuses a sign-in on a website off the login list”,
   “typing into a sign-in page”, “a blocked sign-in website”.
4. **A yes before anything leaves.** Sending a form, downloading, paying or
   ordering — and a button or link that deletes, cancels, withdraws or
   agrees to something — waits for the person's yes. Recognised from the
   element (form, link target, its words), so a site that hides an order
   behind an unlabelled control can slip past; a yes carries it out exactly once, a
   no tells the agent so. Taking over cannot side-step an open question. The
   person is shown where it goes and what is in the fields, and the yes holds
   for exactly that: the element is read again before it is carried out, and
   when its form, address or a visible value changed, nothing is sent. What
   was in the fields is shown, never recorded. *Pinned by* “asks before
   sending, paying or downloading”, “the yes and what it was given to”.
5. **What the person types goes to the browser and nowhere else** — not
   into the history, not to the agent, which sees nothing while the person
   operates it.
6. **History is append-only, the state derived.** `sessions` never
   changes; `session_events` is only inserted into; the state is the newest
   state-bearing event. A restart ends every open session and says so.
   *Pinned by* “closes what a restart left open”. After
   `BROWSER_RETENTION_DAYS` (default 90) an ended session goes with its
   history — the one deletion, and never of an open session. *Pinned by*
   “forgets an ended session after 90 days”.
7. **Nothing in the browser connects inside the network.** Images, scripts
   and XHR a page makes may come from any public address, never from an
   internal one. The DevTools guard refuses them by name; every connection of
   the browser also goes through a proxy of the session's own
   (`server/outbound.ts`), which decides on the resolved address — so shared
   and service workers, WebSockets, beacons and a public name that points
   inside are covered too. In a generated stack PS-13 is also on a Docker
   network of its own, away from the other services. *Pinned by*
   `test/sites.test.ts` (“lets a page fetch from anywhere public”, “connects
   to the public internet”) and the real-Chromium test (“lets nothing in the
   browser connect inside the network”).
8. **A remembered sign-in is the person's choice, the website's cookies
   only, and never kept here.** Giving the browser back with `remember`
   cuts the cookies down to the sign-in websites of this session and holds
   them in memory until the caller takes them, once; PS-05 keeps them
   encrypted for at most 30 days. On `open`, only cookies for websites the
   current rule lets the person sign in to are loaded. The history records
   *that* something was remembered or loaded, and for which hosts — never a
   cookie. *Pinned by* “remembering a sign-in” in `test/sessions.test.ts`.
9. **A download leaves only after a yes, and only as a harmless kind of
   file.** Chromium saves into the session's own folder under its own id,
   never a name the website chose, and cancels a download past 10 MB while
   it comes down. A file is kept only when the person said yes to the click
   that started it (or downloaded it themselves while they had taken over),
   and only when its first bytes make it a PDF, PNG, JPEG, CSV, plain text,
   XML without a document type declaration, or a DOCX/XLSX/PPTX without
   macros or ActiveX — never a program, script, web page, SVG or archive.
   At most 5 files and 25 MB a session, held in memory until the caller
   takes them, once; the folder copy is deleted as it is read. The history
   records name, type, size and SHA-256, or why a file was discarded — the
   agent is told only that a file is attached, never its content. *Pinned
   by* `test/files.test.ts`, “lets a file leave only after a yes” in
   `test/sessions.test.ts`, and the real-Chromium test (“hands back what a
   click downloaded, and cancels a download past the limit”).
10. **An upload is the person's yes to one file on one website.** The agent
   never names a path: its caller hands the file over (`files/give`, after
   proving who it is — only then is the larger body read), checked as a
   download is, and the agent names the handle it got. `upload` asks the
   person with the file's name and the website; a yes puts it into that
   field once, a no uploads nothing. Clicking a file field directly is
   refused. The history records name, type, size, hash and website, never
   the content. *Pinned by* “uploads a file its caller handed over only
   after a yes” and the real-Chromium test (“puts a handed-over file into a
   file field”).
11. **A preview inside the network opens only when named twice.** Pages and
   their requests never reach an internal address — except a check agent's
   preview, by its exact origin (scheme, host, port), when both the approval
   (`rule.preview_sites`) and this service (`BROWSER_PREVIEW_ORIGINS`) name
   it. One side alone opens nothing; another port of the same host stays
   closed. *Pinned by* `test/previews.test.ts`.
12. **Screenshots are evidence, not surveillance.** The agent takes one with
   `screenshot` (at most 30, 2 MB each); never while the person operates the
   browser — the agent waits then. They go to the caller with the files and
   are recorded by name, address and hash. *Pinned by* “takes screenshots as
   evidence” in `test/previews.test.ts`.

## Language

The person is asked in the company's language, `DEFAULT_LANGUAGE` (`en`, `de`;
an unknown code refuses to start). The history stores the question in English,
as the agent gets it, and translates it when it is read. Texts:
`shared/locales/`, held complete by `test/i18n.test.ts`
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).

## API

All routes need `X-Service-Token`; the admin session reaches only health,
readiness and metrics.

| Method & path | Scope | Purpose |
| ------------- | ----- | ------- |
| `POST /api/sessions` | sessions | `{ref, person, rule, company_data, storage_state?}` → the session (the same one again for the same `ref` while open). `storage_state`: remembered sign-ins (≤ 1 MB). 429 when all browsers are busy. |
| `GET /api/sessions/:id` | sessions | State and history. |
| `GET /api/export` | export | `?subject=<email>` → everything held about one person (GDPR Art. 15): their sessions, events and confirmed websites. The operator's token, `deploy/export-subject.mjs`. |
| `POST /api/sessions/:id/act` | sessions | `{action, arguments}` (open, read, click, type, select, back, upload, request_help) → `{status: done, text}` · `{status: waiting, wait, reason}` · `{status: declined}`. |
| `GET /api/sessions/:id/waits/:wait?timeout_ms=` | sessions | Long-poll (≤ 25 s) for the person's answer. A session that closed meanwhile answers `{status: declined, ended: true}` — a caller whose run paused starts again rather than resumes. |
| `POST /api/sessions/:id/sign-ins/take` | sessions | The sign-ins its person asked to remember, `[{host, state, expires_at}]` — handed over once. |
| `POST /api/sessions/:id/files/give` | sessions | `{name, content}` (base64, ≤ 10 MB, a kind a download may be) → `{file: {file, name, type, size}}` — the handle the agent names in `upload`; held until used once or the session ends. |
| `POST /api/sessions/:id/files/take` | sessions | What the browser downloaded after a yes, `[{name, type, size, sha256, content}]` (content base64) — handed over once; take before closing. |
| `DELETE /api/sessions/:id` | sessions | The run is over. |
| `GET /api/people/sessions?person=` | watch | That person's sessions. |
| `GET /api/sessions/:id/view?person=` | watch | State, address, what it waits for, history. |
| `GET /api/sessions/:id/frame?person=` | watch | The live picture: `{frame: base64 JPEG \| null, type}`, never cached. |
| `POST /api/sessions/:id/takeover` | watch | `{person, confirm_site?}` |
| `POST /api/sessions/:id/input` | watch | `{person, event}` — click, scroll, key or text; 409 unless taken over. |
| `POST /api/sessions/:id/give-back` | watch | `{person, remember?}` |
| `GET /api/login-sites` | login-sites | Sign-in websites people confirmed for themselves `{confirmed: [{person, host, confirmed_at}], blocked: [{host, blocked_by, blocked_at}]}`. |
| `POST /api/login-sites/block` · `/unblock` | login-sites | `{host, actor}` · `{host}` — a blocked host loses its confirmations, and nobody can confirm or sign in to it again until unblocked. |
| `POST /api/sessions/:id/confirm` `{approve}` · `pause` · `resume` · `stop` | watch | `{person}` |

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
guard — Fetch pauses every request in every tab and frame, redirects
included; documents need the rule's yes, everything else only "not internal"
— the live picture and the person's input.

The Chromium binary comes from the image (`CHROMIUM_PATH`, or the one
Playwright installed). Chromium's own sandbox needs a user who is not root
and a kernel that lets them open namespaces, which a container without
capabilities does not. There `BROWSER_SANDBOX=container` starts it without, and
the container is the only fence; outside one, run the service as a user and the
browser keeps its own. The provisioned stack (`deploy/`) installs
Alpine's Chromium in the image and gives the container its own ceiling
(2 GB, 1.5 CPUs, 1 GB shared memory), a user who is not root, no capabilities and
`no-new-privileges`, on a Docker network of its own with only those who drive,
front and measure it. Blocking outgoing traffic from this container to
private ranges at the host firewall is a further fence, for the case that a
page breaks out of Chromium. The session's proxy speaks to the internet
directly; a company proxy in front of it is not supported. `test/chromium.test.ts` drives the real browser against a local website and
is skipped where none is installed.

## Data

`sessions` (ref, caller, person, the pinned rule, company data, times),
`session_events` (what happened: opened, visited, refused, action,
needs_person, taken_over, given_back, confirm_asked, confirmed, declined, not_sent, signed_in,
paused, resumed, closed, sign_in_remembered, sign_ins_loaded, downloaded, download_discarded, upload_offered, uploaded, screenshot — addresses,
hosts, element labels and a downloaded file's name, type, size and hash, never typed text, a cookie or a file's content; also sign_in_not_remembered),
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
- Uploading a file the caller did not hand over: the agent names handles, never paths.
- Shared or persistent profiles: every session starts empty, apart from
  the remembered sign-ins its caller hands it.
- Keeping cookies: the caller (PS-05) keeps remembered sign-ins, encrypted;
  this service holds them only in memory until they are taken.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
