# PII Map & Data-Retention Levers

Where personal data lives across the Platform Services, and the lever that
bounds or removes it. This is the reference for a customer's DPA / GDPR
obligations. Tenancy is **per-customer deployment** (see
[`DEPLOYMENT-MODEL.md`](./DEPLOYMENT-MODEL.md)), so each customer's data is
already isolated at the deployment boundary — this map covers what lives inside
one customer's stack.

## Platform Services

| Service | Personal data it holds | Retention / erasure lever |
| --- | --- | --- |
| **PS-01 Identity** | User email, name, password hash, second-factor secret and recovery-code hashes (credentials, not personal data, but erased with the person), the coarse labels of the devices a person signed in from ("Safari on iOS", to tell them about a new one), org membership, auth-event IPs, the places a person signs in from (`login_places`: an HMAC of the address, no address) | `POST /api/users/:id/erase` anonymizes email/name, scrambles the password, removes the second factor, its recovery codes, the known devices and places, takes the address and the IPs out of their sign-in events, bumps `token_version` (kills live sessions), **revokes every API key that person minted** and disables the account, keeping the row+id for referential integrity. Records a `user_erased` audit event carrying the number of keys revoked. With `WORKFLOW_URL`, disabling or erasing also puts `identity.person_left` (org, email) in `person_left_outbox` until PS-02 has it, then deletes the row. The keys matter: one is verified against its own hash and carries the permissions its creator held — `platform:admin` among them — so leaving them live left the erased person's authority working after every other door had been locked. A merely *disabled* account keeps its keys, deliberately: a suspension is reversible and a service account should not stop mid-pipeline. `GET /api/api-keys` reports `created_by` so an operator can see which keys a leaver minted before deciding. |
| **PS-02 Workflow** | Whatever the caller puts in event/instance `payload`/`input` (may reference people) — among them PS-01's `identity.person_left`, which carries the leaver's email to its subscriber (MOD-18) | No dedicated PII store; payloads are caller-controlled. `RETENTION_DAYS` deletes ended instances with their events, delivered and dead deliveries and the keys of ingested events; `DELETE /api/instances/:id` erases one ended instance now. Running instances and pending deliveries are never touched. |
| **PS-03 Notification** | Recipient address (email/phone), message subject/body (often personal). **Person notifications** (docs/NOTIFICATIONS-PLAN.md): push subscriptions per person and device (the browser's push endpoint and keys, a device label), notification preferences, notifications addressed to a person (title and detail name records and people), which digests went out | `RETENTION_DAYS` prunes **sent** and **dead** messages on tick (`pruneMessages`). In-flight (`queued`/`failed`) messages are never pruned. Handled notifications are deleted after 60 days (`EVENT_RETENTION_DAYS`). A device's subscription goes when the browser drops it, after ten failed pushes, when the person signs out of the shell on it, or with `POST /api/push/subscriptions/remove {recipient}` (all their devices — the step for an erasure). |
| **PS-04 AI Platform** | Prompt/response text and RAG documents (may contain personal data). Reading into fields (`/api/extract`) keeps **no content**: what it was given goes to the chosen model and the answer back to the caller. The `extractions` table of earlier versions is kept as it was, no longer written. Model connections hold vendor **API keys** (AES-256-GCM under `AI_ENCRYPTION_KEY`, never returned); each approved model says whether it may receive personal data, and a call flagged `personal_data` is refused by one that may not. A model of the `local` connection (PS-14) is approved for personal data by itself: what it receives stays on this server. A reading by class (`tier`) is logged with tokens, cost and routing only — not its text, not the answer. The call log names the calling module and the person it acted for, and for a call by class which models were passed over and why | Text of calls, agent transcripts and cached embeddings go after `COMPLETIONS_RETENTION_DAYS` (default 90); who, model, tokens and cost stay. MOD-18 and MOD-12 send `keep_content: false`: their text is gone after an hour, their own record is the only one. On request: `DELETE /api/completions/:id` blanks a call, `DELETE /api/rag/documents/:id` and `/api/rag/collections/:collection` remove documents with their cached embeddings. |
| **PS-05 Integration** | Third-party **credentials** (AES-256-GCM encrypted, never returned), external account ids. A mailbox (`imap`) connection holds the mailbox password the same way; the mail itself is **passed through, not stored** — fetched, parsed and handed to the module, nothing of it kept. A failed read is recorded on the connection's events as what failed, never a message or a password | Credentials are encrypted at rest with `INTEGRATION_ENCRYPTION_KEY`; deleting a connection removes them. The messages stay in the mailbox (marked read), under the mailbox owner's own retention. |
| **PS-05 Connector gateway** | Per connector: who requested and approved it (`gateway_events`, emails), the **sign-in of each person** who connected their own account (`gateway_accounts`: email + access/refresh token, AES-256-GCM), a pending sign-in for 10 minutes (`gateway_oauth_states`), the people allowed to use a company sign-in, and a **call log** (`gateway_calls`: person, run, action, duration, size — **never the content**: what Microsoft or a remote server answers is passed to the run, not stored) | Tokens encrypted with `INTEGRATION_ENCRYPTION_KEY`; a person removes their account in MOD-18 (`manage` anyone's), withdrawing the connector stops every use at once. The call log and events are kept as the record of who used what. A **web** connector sends each search query to the search provider the admin chose (Brave Search: processor terms with the provider), and the pages an agent reads to their sites — neither query nor page is stored here. A run that also reads company data never searches and reads only listed websites. A **browser** connector's runs open sessions at PS-13 (`gateway_browser_sessions`: person, run, session). **Remembered sign-ins** (`gateway_browser_sign_ins`: person, agent, website, the website's cookies AES-256-GCM encrypted, created and expiry dates) are kept at most 30 days, removed when expired, by their person in MOD-18 ("Meine KI-Apps"), or all of a person's at once (`DELETE /api/gateway/browser/sign-ins?person=`) — which MOD-18 calls as soon as PS-01 reports the person disabled or erased (`identity.person_left` through PS-02). |
| **PS-06 Files** | Object contents + metadata (whatever is uploaded) | Objects deleted via `DELETE /api/objects/:bucket/:key`; buckets are operator-managed. An object stored with `retain_until` — MOD-04's issued documents, MOD-09's documents with a retention class — **cannot be deleted before that day**, by anybody over the API (Art. 17(3)(b) GDPR); the day can only move later. MOD-12's attachments carry none. |
| **PS-07 Audit** | Actor ids, and before/after snapshots that may embed personal data | `RETENTION_DAYS` (applied hourly by the service, or at once with `POST /api/rotate`) prunes events older than the window while advancing the hash-chain anchor, so the tamper-evident chain still verifies over the surviving events. |
| **PS-08 Payments** | Payment reference, amounts, PSP ids (pseudonymous); no card data (that stays at the PSP) | Intents/ledger are financial records — typically retained for statutory periods, not erased. No raw PAN is ever stored. |
| **PS-09 Search** | Indexed titles/bodies/facets (mirror of source records, may be personal) | Index is an upsert mirror; `DELETE /api/index/:collection/:id` removes a document. Re-index from source is the source of truth. |
| **PS-10 Number** | None (sequence counters only) | n/a |
| **PS-11 Customers** | Party master data for customers **and suppliers**: name, contact person, email, VAT id, postal address, IBAN/BIC — this is the **primary** copy for the modules that consume it (MOD-04, MOD-06, MOD-10, MOD-13), not a mirror. Also the stack owner's own `self` party, which is company data rather than personal | `POST /api/parties/:id/erase` anonymizes name/contact/email/VAT id/address/bank details in place and archives the party, keeping the row, its id and its `party_refs` so every module's foreign reference stays valid (the same stance PS-01 takes for users). `POST /api/parties/:id/archive` retires a party without erasing it; archived parties are never matched by VAT id or email, and never filled in again. A merged-away party keeps its row as a redirect: erasing either id erases the whole chain, and `erased_at` keeps a later import from bringing the person back. |
| **PS-12 Banking** | **Every movement on the company's accounts**: name, IBAN and purpose text of whoever paid or was paid (`statement_entries`), the same once more in the files as the bank sent them (`downloads`), payment files on their way to the bank inside the recorded conversations (`bank_exchanges`, signed and encrypted envelopes), and who submitted or released an order (`order_events`, `connection_events`: the person's sign-in) | Statements are accounting records (§ 147 AO, § 132 BAO) and have no erase route; the lever is the end of that period. `EBICS_EXCHANGE_RETENTION_DAYS` (default 730) deletes the conversations on every tick. |
| **PS-13 Browser** | Per session: the person it belongs to, the caller's run reference, the pinned site rule, and its **history** (`session_events`: addresses visited or refused, element labels clicked, who took over, gave back, said yes or no, which hosts a sign-in was remembered for or loaded on, a downloaded or uploaded file's name, type, size and hash, and where it was uploaded to). **Never** what the person typed, never a password, a cookie or a file's content. `person_login_sites`: websites a person confirmed for signing in. The live picture is not stored. Remembered cookies pass through in memory only, until PS-05 takes them | Sessions close with their run or after `BROWSER_MAX_MINUTES`, and the browser's profile (cookies, cache) is deleted with it; the history stays as the record of who did what in whose browser, for `BROWSER_RETENTION_DAYS` (default 90, as MOD-18's runs), then goes with the session. |
| **PS-14 Local Models** | **No content of any conversation**: messages, tools and answers pass through to the engine on this server and back to PS-04, and are not written anywhere — the engine keeps no history either. The call log (`calls`) names the machine (PS-04) and the **module** it called for, never a person, with model, tokens, queue and compute time and the outcome. `model_events`: who installed or removed which model (the admin's name, or `ps-01:user:<id>`). Nothing leaves the server: the engine is reachable only from PS-14 and downloads model weights, nothing else | The call log is pruned after `LOCAL_MODELS_RETENTION_DAYS` (default 90). `model_events` is append-only, the record of which weights ran. |
| **PS-15 Document Reading** | **No content of any document**: the `readings` log holds the document's SHA-256, the route taken (e-invoice, text, model), which fields were found and how many warnings — never names, amounts or bank accounts. A document read by a model goes to PS-04 and from there to that model; which model (if any) is the calling module's admin setting (MOD-04: off by default), and every such call is flagged `personal_data` | The log is pruned after `READINGS_RETENTION_DAYS` (default 365). The bill itself, with supplier and amounts, lives in the module that owns it. |

## Modules

What each module holds about people, and its lever. The paragraphs below give
the reasons and the special cases.

| Module | Personal data it holds | Lever |
| --- | --- | --- |
| **MOD-01 Customer Portal** | Portal accounts (name, email, password hash), their orders with free-text notes, the documents shared with them | see "Erasing a person in a module" |
| **MOD-02 Admin Dashboard** | Customers (name, email, company) and orders with the customer's name — its own small tables, example data unless the company keeps its records here | edit or `DELETE` the customer; an order names its customer in words |
| **MOD-03 Inventory** | Suppliers (name, email), notes on movements and who booked them | *Erase contact* on the supplier (below); movements are history |
| **MOD-04 Invoicing** | Customers, creditors with IBAN, invoices with the parties frozen on them, bills with the supplier's invoice as it arrived, payments, dunning letters with the parties of their day. With a mailbox read (PS-05): sender, subject and dates of every mail, and its PDF, XML and scans — which may be anything somebody sent — but not its text | erase the customer in PS-11 or here; issued documents until the end of the retention period. Mail and files that became no bill are deleted after `retention_days` (Settings, default 180); a file that became a bill, and the sender of its mail, stay with the bill |
| **MOD-05 Employee Directory** | Employees (name, work contact, title, manager), private contact data, change requests | see "Erasing a person in a module" and "Private data" |
| **MOD-06 Procurement** | Suppliers (name, contact person, email), notes, who approved what | *Erase contact* on the supplier (below); who approved is history |
| **MOD-07 Storefront** | Buyers' orders (name, email, address, company, VAT ID), withdrawals | see "Erasing a person in a module" |
| **MOD-08 Reporting** | What its reports select — nothing of its own | `EXPORTS_DIR` rotation, see below |
| **MOD-09 Documents** | Whatever the documents say, user accounts | disposal, see below |
| **MOD-10 CRM** | Contacts (name, email, phone), companies, notes and activities about them | `DELETE` the contact or company |
| **MOD-11 Time Tracking** | Employees, hours, absences (health data), expenses with receipts, payout accounts | see below |
| **MOD-12 Ticketing** | Requesters, conversations, attachments, ratings | see below |
| **MOD-13 Offers** | Customers (name, contact person, email, address), offers with the text sent and the recipient as sent | erase the customer in PS-11 or here; sent offers keep their recipient, they are business letters (six years, § 147 AO) |
| **MOD-14 Grants** | Contact persons and notes on applications, who decided what | edit the application; its events are history |
| **MOD-15 / MOD-16 shells** | A person's boards and preferences, keyed by sign-in email | deleted by the person |
| **MOD-17 Orders & Delivery** | Orders and delivery notes (customer name, contact, email, address) | see "Erasing a person in a module" |
| **MOD-18 AI Agents** | Goals, runs, reports, delegations | `RUN_RETENTION_DAYS`, see below |

**Who changed what.** Every module with staff keeps `change_log`: for each write
that went through, the time, the person (their sign-in name or email), the
route, the record's id and the **names** of the fields sent — never a value. Rows
are refused any update or delete by trigger and stay as long as the module's
database: they answer who changed a bank account or deleted a draft, which is
the purpose they are kept for (Art. 5(2) and 32 GDPR). Read on
the screen *Change log* (`GET /api/change-log`), `manage` only. MOD-01 keeps none (its users are
customers), nor do the personal shells MOD-15 and MOD-16, whose administration
happens in PS-01 and is recorded there. MOD-11 also keeps `time_entry_events`,
each hour entry before and after a change; they go with the employee record.

Modules hold the domain data (customers, employees, invoices, tickets…). Each
owns its own SQLite database and is responsible for its records' lifecycle. The
platform-side levers above cover the **copies** that flow into the services
(audit snapshots, notification bodies, search index, AI prompts) — with one
exception: where a module consumes **PS-11 Customers**, the party record there is
the primary copy of that customer's identity and the module's own row is a handle
on it. Erasing a customer in a stack with PS-11 therefore means erasing the party
*and* clearing the module-local copies. When a module
erases a person, it should also: call PS-01 erase if that person is a platform
user, delete their PS-09 index documents, and rely on PS-03/PS-07 retention to
age out message bodies and audit snapshots.

An issued invoice is the exception to "clearing": MOD-04 keeps its parties
frozen on the invoice (`seller_snapshot`, `buyer_snapshot`) and, from the first
download on, each e-invoice file as it was delivered (`issued_documents`,
refused any update or delete by trigger). That is the document § 14b UStG
requires the issuer to keep for eight years, so erasing the customer clears
the master record and leaves these; for them the lever is the end of the
retention period (Art. 17(3)(b) GDPR), not deletion.

MOD-04's `creditor_history` is the same kind of record: every IBAN, BIC, name
and note a creditor ever had, with who changed it, refused any update or
delete by trigger and kept after the creditor is deleted — it is the evidence
a redirected payment is investigated with. A creditor that is a person (an
employee paid an expense claim) therefore leaves their old accounts here; the
lever is again the end of the accounting retention period, not deletion.

**Health data in MOD-11.** Sick leave is special-category data (GDPR Art. 9).
MOD-11 stores only the type and the dates of a sick day: a note is refused,
and there is no sick-note upload. The kind of an absence is shown only to the
person and to `manage`; everyone else sees every kind as `absent`, once
approved, without who entered it when — in lists, the team calendar and the
shell summary, which counts absences without saying why. Sick leave during
vacation shows to them as the one absence it is, not as two. That a medical
certificate was seen is kept as an event with the person who saw it, never the
certificate; a correction of sick leave takes no reason. The audit event says
`leave.entered` for every kind of leave. Hours, flexitime accounts, leave
balances and contract hours are readable by the person and `manage` only. Leave rows, working-time models and flexitime
bookings block deleting the employee, since working-time and leave records have statutory retention (AT: AZG § 26; DE:
§ 16 ArbZG) and wages are made from them; the person is erased once that
period has passed (below).

### Erasing a person in a module

Each of these needs `manage` (the shop: its admin; the portal: whoever may run
its command), leaves the numbers and takes the person, is refused while the law
keeps the record, and is on the audit trail by row, never by name. The periods
are in `server/retention.ts` with their paragraphs: eight years in Germany,
seven in Austria, ten where the seller's country is not known, from the end of
the calendar year of the newest entry. **An audit or a lawsuit that is running
extends them; no program knows of it, the person who presses the button does.**

| Module | How | What it does |
| --- | --- | --- |
| **MOD-01** | `manage.js erase <email> --by <you>` | Deletes the account with orders and documents, files included. The portal holds copies, so no period applies; take the customer out of the ERP's export too, or the next import brings them back. |
| **MOD-05** | *Erase person* on somebody offboarded (`POST /api/employees/:id/erase`) | Name, address, title, contact, private data and every change request; the row stays as "Former employee 7", with the last working day. MOD-11 is told nothing more: erase the person there, too. No period: a directory holds no payroll. |
| **MOD-07** | Settings → *Erase a customer* (`POST /api/admin/erasures`) | By email address. An order cancelled before it was confirmed or paid goes at once; every other one after its period. |
| **MOD-03**, **MOD-06** | *Erase contact* on the supplier (`POST /api/suppliers/:id/erase-contact`) | Contact person, email and notes at once: they are on no voucher. Free text on a purchase order and what belongs to it after ten years (these modules do not know the country). The supplier stays, under its name. Each module holds its own copy, and so do PS-11 and MOD-04. |
| **MOD-11** | *Erase person* on the Employees screen (`POST /api/employees/:id/erase`) | Name, address, every note, receipt pictures, bank account; hours and amounts stay. |
| **MOD-12** | Settings → *Erase a requester* (`POST /api/erasures`) | By email address. Name, address and every text on their tickets, the agents' included, with all files and their copies in PS-06; references, times, status changes and scores stay. Refused while one of their tickets is open. No period: archive a ticket that is a business letter first. |
| **MOD-17** | Settings → *Erase a customer* (`POST /api/erasures`) | By email address, contact person or name. |

The deleted text is overwritten in the database file (`secure_delete`), not
only unlinked, so a backup made afterwards does not carry it either. Backups
made **before** do: [`BACKUP-RESTORE.md`](./BACKUP-RESTORE.md), "Erasures".
What a colleague did to somebody else's record stays under their name for as
long as that record does, and so does the change log.

Still without a way: a party on an issued document.

**Private data in MOD-05.** Self-service adds a person's private phone, private
address and emergency contact (`employee_private`) — seen by the person and HR
(`edit`), never by colleagues, not in the directory CSV. The change history
(`profile_changes`) and the PS-07 events record field names and people, never
values; a name or address change request keeps the value asked for, because
that is what HR decided on. Lever: `DELETE /api/employees/:id/private` (HR)
erases the private data and what every request asked for, former names
included, once nothing needs it — typically after offboarding.

**The last working day in MOD-05.** `employment_events` keeps every day set, by
whom and when; a day still ahead is seen by HR and the person only. With
`TIME_TRACKING_URL` set, the person's e-mail address, that day and the name of
whoever entered it go to MOD-11 and nowhere else.

**Reminders in MOD-11.** A reminder (unsubmitted week, timer left running) is a
PS-03 message to the employee's email; `reminders_sent` keeps the address, the
occasion and when — PS-03 retention covers the message body.

**Expenses in MOD-11.** Trips (where and why someone travelled, when they
crossed a border), drives, receipts with their pictures (`expense_files`, the
bytes in the module's own database — a hotel bill shows a name and address,
a restaurant receipt what was eaten), and the **payout account**
(`expense_bank_accounts`: holder, IBAN, BIC — append-only, every change with
who made it). Seen by the person and `manage` only; another person's item
answers 404, and a duplicate till receipt is refused without saying whose it
is. The audit events name the claim and the amount, never the account. The
IBAN leaves the module in exactly one place: the expense transfer MOD-04
fetches with the machine token to pay a claim by transfer (and keeps on the
creditor it pays). Receipt pictures are never sent to a model. On a phone,
captures waiting to be sent sit in the browser's IndexedDB until they are
sent; **signing out deletes them**, with the cached login. Lever: these are
accounting records (§ 132 BAO: seven years) and block deleting the employee;
after that period, erasing the person takes the pictures and the bank-account
history with it.

**Sessions in every module.** Each module's `sessions` table holds who is
signed in (the PS-01 email, or the local admin; MOD-01/09 a customer or user
id), when, and when last seen — plus, for an SSO login, the person's PS-01
token, encrypted under `SESSION_SECRET`. Rows go once the session expires
(at most `SESSION_TTL_HOURS`), signed out or not.

**The installed shells (MOD-15, MOD-16).** To open without a connection, a shell
keeps the signed-in name, the module catalogue and the arrangement of its
boards in the browser — no figures and no records. Signing out of a shell
removes that, and signs the person out of every module it can frame through
each module's `GET /session/logout`, which also drops what the module kept in
this browser (`Clear-Site-Data: "storage"` — MOD-11's waiting captures among
it). A shared phone keeps nothing of the last person.

**Attachments, ratings and mail in MOD-12.** Files on tickets (`attachments`,
the bytes in the module's own database — screenshots and logs may show
personal data) follow their event's visibility; a satisfaction rating keeps the
score and the requester's optional comment; `mail_ingests` keeps each taken-over
message's Message-ID, sender address and subject with what became of it, never
the body (that is in the ticket). PS-06 holds a copy of each attachment when
`FILES_URL` is set. Lever: Settings → *Erase a requester* (above) takes all of
it, the PS-06 objects under `mod-12-attachments/<ref>/` included; while PS-06
does not answer, their keys wait in `files_to_delete` and are tried again. A
Message-ID stays as a keyed hash, so that a mail handed out twice does not
bring the person back. Not reached: the mail in the mailbox itself, and mails
sent, which PS-03 deletes after its retention period.

**Text, share links and disposals in MOD-09.** The text read out of every
version (`version_text`) and the search index (`document_search`) hold
whatever the documents say — names, addresses — beside the files they come
from, and go with them on disposal. With `SEARCH_URL` set, PS-09 holds each
document's title and text too (removed on soft delete and disposal). Share
links store only a hash of the token and an optional note naming who it is
for; `share_events` records when a link was used — no IP addresses. A
disposal record keeps no title and no content, only the period, the count
and hashes of what was destroyed and who did it. Lever: disposal once the
retention period has passed (`POST /api/documents/:id/dispose`); erasing
before then is a legal judgement and has no route. The copy in PS-06 is held
until the latest day a class ever gave it, so a class that was too long and is
corrected frees the document here, but not that copy.

**Buyers in MOD-07.** An order keeps name, email, shipping address and, for a
company, its name and VAT ID (`orders`) — business records with statutory
retention, so an erasure waits for its end. `withdrawals` keeps what a consumer
declared (name, email, order, what for), including one that matched no order.
With `PAYMENTS_URL` set PS-08 and, through it, Stripe get the order reference
and the amount, and the address the customer returns to — which carries the
token that opens the order's status page. What the customer types on the
payment page goes to Stripe alone. With `NOTIFICATION_URL` set PS-03 holds the
confirmation mail (address, items, the same link) under its own retention.

**Exports and parameter values in MOD-08.** A report reads whatever its SQL
selects, so a CSV or Excel export (`EXPORTS_DIR`) holds whatever personal data
the source holds — as files, outside any module's erasure. The run history
(`runs.params`, append-only) and saved schedules and charts keep the
parameter values they used, which can be a name if a report filters by one.
Rotate `EXPORTS_DIR` by your retention period, and prefer reports over a
module's published `report_*` views (`SOURCE_VIEWS_ONLY`), which expose what
that module chose to publish rather than its whole schema.

**Runs and reports in MOD-18.** A run's steps (`run_steps.input`, `.output`)
hold what the model was sent and answered — the goal, and whatever the
actions returned with the person's rights: names, amounts, customers. With
`AI_URL` set, the same text goes to PS-04 and through it to the approved
model, which is why the admin marks each model for personal data or not.
Reports hold the model's summary and are private to their person until they
share them (`visibility`, `shared_with` by e-mail); `manage` can delete a
report but not read it. Every run, step, version and report event names the
person (append-only). Lever: `RUN_RETENTION_DAYS` (default 90) blanks the
content of older steps and deletes reports nobody chose to keep; who, when,
tokens and cost stay. Someone who leaves has their executions paused at the
next run (PS-01); erasing them means deleting their agents, executions and
reports, which takes their runs with them.
**Unterlagen** (`execution_files`) are files a person gave their agent to
upload — an invoice, a form, a certificate. Only that person sees them;
the model sees their names, never their content; each upload is confirmed
in the browser. Removed by the person, or with the execution.
**Check protocols** (`run_checks`) hold a check agent's verdict and note
per step; its screenshots are attachments like downloads — a preview can
show test or real customer data, so they follow the report the same way.
**Attachments** (`run_files`) are files a run's browser downloaded after its
person's yes — an invoice, a price list, a statement, so they can name
anyone. Visible to the run's person and to whoever may see the report;
deleted with the report, and by the same `RUN_RETENTION_DAYS` unless the
report is kept. PS-05 passes them through without storing them; PS-13 holds
them in memory until they are taken (its history keeps name, type, size and
hash only).
**Proposals** (`proposals`, `proposal_events`) hold what an agent wanted to
change — the arguments of a writing action, e.g. a mail draft's recipients
and text — and what the person approved, visible only to that person. The
same `RUN_RETENTION_DAYS` blanks them (undecided ones expire first); the
action, who decided and when stay. What the action answered is kept as an
excerpt of at most 500 characters.
**Agents started by an event.** PS-07 forwards each module's audit record to
PS-02 as an event with only the module, the action, the record's reference
(`ticket:42`) and the time — never the actor or before/after. PS-02 keeps it
in its delivery queue like any webhook payload; MOD-18 keeps it with the run
it started (`run_causes`). A reference can be a customer's or an order's
number; the employee directory and time tracking start no agents, so no
event names what a person did at work.
The delegation an execution reads modules with is kept sealed
(`execution_delegations`, AES-GCM under `SESSION_SECRET`); PS-01 keeps which
person delegated which modules to MOD-18 (`delegations`: person, modules,
label, when used — the token only as an HMAC), and a disabled person ends
every one of them.

## Over MCP to AI apps

Where the admin switches a module's MCP server on
([`MCP-CONTRACT.md`](./MCP-CONTRACT.md)), what a tool returns leaves the stack
for the **model provider of the assistant the person connected** (Microsoft,
Anthropic, OpenAI…) — the customer's decision, made with the switch; the
confirmation says so. Tools return only what their list needs: no private
employee data, no bank details of people, no public link tokens. MOD-05's
tools carry what its directory shows every signed-in colleague — name, work
e-mail and phone, job title, department, manager — never `/private`, profile
requests or onboarding. Kept in the module itself:

| Table | What | How long |
| --- | --- | --- |
| `mcp_keys` | who holds a key, its label, scope, dates — the key only as a MAC | until deleted with the database; revoked keys stay as history |
| `mcp_calls` | who called which tool when, via which client, status, duration — **no arguments, no answers** | 90 days |
| `mcp_settings_history` | who switched what on or off | append-only |

When a person leaves, disabling them in PS-01 revokes their keys at the next
check; without PS-01 an admin revokes them in the AI apps screen.

**The stack's one address (MOD-18 `/mcp/stack`).** The same applies to every
module it offers. Kept besides:

| Where | What | How long |
| --- | --- | --- |
| PS-01 `oauth_grants` | which person connected which AI app (its client id and name) to which address, when, when last used | until "Trennen" or the person's erasure; ended ones stay as history |
| PS-01 `oauth_codes` · `oauth_tokens` | codes and tokens, only as MACs | a code a few minutes, a token until it expires (1 h / 30 days) |
| MOD-18 `stack_app_requests` | apps the admin has not allowed that tried, and the last person who tried | until the admin allows the app |
| MOD-18 `stack_delegations` | the delegation a person's connections read the modules with, sealed (AES-GCM under `SESSION_SECRET`) | renewed daily; ends with the person in PS-01 |
| MOD-18 `stack_settings_history` | who allowed which app and offered which module | append-only |

A disabled person's tokens stop at once: PS-01 is asked on every request.

## Subject access & portability (Art. 15 / 20)

"Send me everything you hold about me" arrives with a one-month deadline, and
reading SQLite files by hand is not an answer. Each service that holds
subject-addressable personal data exposes `GET /api/export?subject=<email>`:

| Service | What it returns |
| --- | --- |
| **PS-01 Identity** | The user account (never the password hash), their roles, their auth events, API keys they minted — and failed logins recorded under an address with no account, which are still a trace about that person. Scoped to the caller's organization; requires `user:write`, not the directory-level `user:read` that every role down to viewer holds. |
| **PS-03 Notification** | Messages sent to that address, with subject and body — an invoice mail is personal data with content — plus their delivery events; their push devices (label and dates, never the endpoint or keys), notification preferences, the notifications addressed to them and which digests went out. |
| **PS-07 Audit** | Events they caused (`actor`), and events that merely mention them: a before/after snapshot can embed someone's data without their name ever being the actor. An export never deletes; the chain is append-only, and erasure there is the retention window instead. |
| **PS-02 Workflow** | Workflow inputs, events and webhook payloads whose text mentions them. |
| **PS-04 AI Platform** | Questions and answers still within `COMPLETIONS_RETENTION_DAYS`, knowledge texts and embedded texts that mention them; the model approvals an admin gave. |
| **PS-05 Integration** | Their connected accounts, remembered sign-ins and every action that ran in their name — never a token or cookie. |
| **PS-11 Customers** | The party master record (the PRIMARY copy, not a mirror), its per-module references — which say which other systems here hold a row about the same person — and any duplicate merged into it. |
| **PS-12 Banking** | Bank entries by **IBAN or name** — a bank knows no email address, so pass them with `--also`; a name also finds namesakes. For staff: the orders they submitted or released. |
| **PS-13 Browser** | Browser sessions run for them, what happened in each, the sign-in websites they confirmed. |

The others hold nothing addressable by a data subject: PS-06 opaque objects,
PS-08 pseudonymous financial records, PS-09 a mirror of module records, PS-10
counters, PS-14 no content and no person, PS-15 hashes of documents it read.

**Every module** answers for itself on `GET /api/subject-export`: what it holds
about the person in sections with readable field names, their files, what they
did as staff, what it left out and why — and, separately, the records where only
the name matches or a text mentions them, which a human has to look at. The
contract, and what makes somebody certain, is in
[`SUBJECT-EXPORT.md`](./SUBJECT-EXPORT.md); each module's rules, table by table,
are in its `server/subject-rows.ts`, and its suite fails for a column nobody
decided on.

The operator's token (`STACK_OPERATOR_TOKEN`) is granted `export` on exactly the
services that answer and on every module; `deploy/test/export-subject.test.ts`
holds that list, the tool's and this map to the registry, and
`deploy/smoke-stack.mjs` asks the running services and modules.

`deploy/export-subject.mjs` fans out across one customer's stack and puts the
report and the files into a new folder:

```sh
node deploy/export-subject.mjs --manifest ./customers/xy/manifest.json \
  --subject ada@example.com --also DE89370400440532013000 --also "Ada Example" \
  --out ./ada
```

**Read the report's `gaps` and `check_by_hand` before sending it.** A service or
module that could not be reached is a gap, never an empty source: the report then
says `complete: false` and the command fails.

## Configuring retention

A generated stack writes these into its `.env`, each with a default to be
reviewed against the customer's own deletion policy, and passes them on:

| `.env` | Service | Default | What goes after that many days |
| --- | --- | --- | --- |
| `AUTH_EVENT_RETENTION_DAYS` | PS-01 | 180 | the sign-in log with IP addresses |
| `WORKFLOW_RETENTION_DAYS` | PS-02 | 365 | ended workflows, delivered and dead webhook payloads |
| `MESSAGE_RETENTION_DAYS` | PS-03 | 365 | sent and dead messages with their text |
| `AUDIT_RETENTION_DAYS` | PS-07 | 3650 | audit events with their before/after snapshots |

PS-04, PS-12, PS-13, PS-14, PS-15 and MOD-18 bring a period of their own
(tables above). PS-07 keeps one chain and prunes only its oldest end, so there
is one period for every event: ten years, the longest a tax audit reaches back
(§ 147 AO; § 132 BAO: seven). Shorten it if no module of the stack keeps
accounts. `0` keeps for ever. A service run on its own without the variable
keeps everything in PS-02, PS-03 and PS-07.

## Deliberately deferred

- **e-invoicing archival** (ZUGFeRD/XRechnung long-term storage) — tracked in
  [`PLATFORM-READINESS.md`](./PLATFORM-READINESS.md) D2.
- **Automated cross-service erasure orchestration** (one "erase this person"
  call fanning out to every service) — today it is the operator/module's job,
  guided by this map. The read side of that fan-out now exists
  (`deploy/export-subject.mjs`); the write side does not, deliberately, because
  an erasure that half-succeeds across four services is worse than one an
  operator performs deliberately.
