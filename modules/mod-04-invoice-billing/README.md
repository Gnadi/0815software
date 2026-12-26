# MOD-04 · Invoice & Billing

Generate, send, and track invoices. PDF export, payment status, customer
ledger — and, in the other direction, the bills you owe with a SEPA
credit transfer file to pay them. Part of the
[0815software](https://0815software.com) module catalogue — standard
business software, AGPL-licensed, always free.

Five correctness properties are the point of this module, and the test
suite proves each of them:

1. **Totals are never stored, they are derived.** An invoice stores line
   items only (quantity, unit net price in integer cents, VAT rate);
   net, VAT-per-rate and gross are always recomputed from the lines by
   one shared function — so the API, the editor preview and the PDF can
   never disagree, and nothing can drift.
2. **Numbering is gapless and sequential per year** (`INV-2026-0001`),
   the Austrian/German legal expectation. Numbers are assigned
   atomically at the moment a draft is finalized — drafts have no
   number, deleted drafts leave no gap, and a cancelled invoice keeps
   its number forever. An invoice cannot be dated in the future, and dating
   one before the last issued (or more than a year back) has to be confirmed
   (`confirm_backdated`, else 409): numbers and dates run together.
3. **Sent invoices are immutable.** Any edit or delete of a sent invoice
   is a 409; corrections happen via cancellation (which keeps the
   number) plus a new invoice. "Overdue" and payment status are derived
   at read time, never stored.
4. **A bill is paid once.** The module also runs the *other* direction —
   bills you owe, and the SEPA credit transfer file (`pain.001`) that
   pays them in your online banking. A bill enters at most one live
   payment run, enforced by a unique index rather than by care, and a
   produced file never changes afterwards. See
   [Bills and the SEPA payment file](#bills-and-the-sepa-payment-file).
   A bill for a MOD-06 purchase order is paid only when the three-way match
   says what arrived covers it — or a manager released it with a reason. See
   [Matched against the purchase order](#matched-against-the-purchase-order-mod-06).
5. **An issued invoice keeps saying what it said.** Finalizing freezes the
   seller and the buyer into the invoice; the PDF, the XRechnung and the
   ZUGFeRD file are rendered from that copy, so a later address change never
   rewrites an invoice already sent — and every e-invoice file is produced only
   when it validates. The PDF also keeps the language it was issued in, whatever
   `DEFAULT_LANGUAGE` says later (`test/invoice-language.test.ts`).
   See [E-invoices](#e-invoices-xrechnung-and-zugferd).

## Stack

Deliberately standard and boring (same as MOD-01 … MOD-03):

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| PDF      | Hand-rolled minimal writer — zero deps        |
| PDF/A-3  | Same writer + TrueType subsetting (ZUGFeRD)   |
| Styling  | Hand-rolled CSS, no framework                 |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`, `react-dom`.
That's all — the PDF generator is ~200 lines of this repository, fully
offline, no CDN, no external services. The PDF/A-3 container for ZUGFeRD
(`server/pdfa.ts`, `server/ttf.ts`) is equally dependency-free; it embeds
Liberation Sans / Mono, shipped in `assets/fonts` under the SIL Open Font
License.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-04-invoice-billing
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3004
npm run dev:api

# terminal 2 — UI on :5194 (proxies /api to :3004)
npm run dev:web
```

Open http://localhost:5194 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3004
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

No stored derived state — money coming in, reminding and repeating it, the
e-invoices that went out, and money going out:

```
customers          name, email, vat_id, address              (CRUD via UI/API)
                   + street, postcode, city, country_code, buyer_reference,
                   einvoice_address, debtor_account, supplier_number,
                   registration (BT-47), einvoice_format (xrechnung |
                   zugferd | ebinterface | none)
                   (all optional)
invoices           number (NULL for drafts), customer, status,
                   issue_date, due_date, payment_terms_days,
                   note, cancellation audit trail (when, reason, cancelled_by —
                   NULL on cancellations from before the column),
                   buyer_reference, delivery_date, period_start / _end
                   (the service period, both or neither), tax_exemption_category
                   / _reason, seller_snapshot / buyer_snapshot (JSON,
                   frozen at finalize — see E-invoices), line_rounding
                   (decimal | float, fixed at finalize — see Money),
                   language (of its PDFs, fixed at finalize; NULL on a draft)
invoice_lines      invoice, position, description, quantity (at most four
                   decimals), unit (UN/ECE Rec 20, C62 = piece by default),
                   unit_price_cents, vat_rate (0 | 7 | 10 | 13 | 19 | 20)
payments           invoice, date, amount_cents, note, actor (who recorded it;
                   NULL on payments from before the column)
                   external_ref (a bank booking's key, or ps08:<intent>)
                   attempt (0; counts up after a correction, see below)
                   UNIQUE (external_ref, invoice, attempt)  ← one arrival, one payment
payment_reversals  payment, kind (correction | returned), date, amount_cents,
                   reason, actor — append-only; paid = payments − reversals
online_payments    invoice, PS-08 intent id / public_id, amount_cents,
                   started_by, PS-08's last status, problem
                   UNIQUE (public_id)      (only with PAYMENTS_URL set)
invoice_counters   year → last_seq                           (the number source)
accounting_settings  one row: DATEV / BMD export settings (JSON), who saved it
seller_settings      one row: the seller fields the admin set (JSON), who saved it
dunning_settings     one row: the dunning levels (JSON), who saved it
dunning_notices      invoice, level, what was claimed, the letter text, both parties that day
                     UNIQUE (invoice, level)   ← append-only
credit_notes         invoice, seq, number (<invoice>-GS<seq>), issue_date,
                     reason, actor   UNIQUE (invoice, seq) ← never updated
credit_note_lines    credit note, position, description, quantity, unit,
                     unit_price_cents, vat_rate (positive, like any 381)
recurring_invoices   name, customer, interval, start/end date, active,
                     the draft it produces (JSON)
recurring_runs       template, period start/end, the draft it produced
                     UNIQUE (template, period_start)   ← once per period
issued_documents     invoice, document (invoice | cancellation |
                     credit_note:<id>), format, number, the file's bytes,
                     sha256, renderer, who fetched it first, when
                     UNIQUE (invoice, document, format)
                     ← append-only; triggers refuse UPDATE and DELETE
archive_deliveries   issued document, when PS-06 took it, until when it keeps it, attempts, last error
bill_documents       bill, filename, type, the file's bytes, sha256, who, when
                     UNIQUE (bill, sha256)
                     ← append-only; triggers refuse UPDATE and DELETE
bill_mailbox_settings  one row: the mailbox, how often, how long kept (JSON), who saved it
incoming_mails       Message-ID, place in the mailbox, sender, subject, dates,
                     what was left out and why; never the text of the mail
                     UNIQUE (dedupe_key)   ← each message once
incoming_documents   mail, filename, type, bytes (emptied once a bill has them),
                     sha256, received_at   ← deleted after the retention period
incoming_decisions   APPEND-ONLY: document, set_aside | reopened | billed, bill,
                     reason, actor, at; goes with its document
                     UNIQUE (document) where billed, UNIQUE (bill)

creditors          name, iban (validated), bic, note         (who we pay)
creditor_history   APPEND-ONLY: creditor, event (created|changed|confirmed|
                   deleted), field, old_value, new_value, actor, at
                   ← one row per changed field; triggers refuse UPDATE and
                     DELETE, and it outlives the creditor
bills              creditor, reference, remittance, amount_cents (GROSS),
                   issue_date, due_date, note, paid_at, cancelled_at,
                   po_number?, net_cents?            (the MOD-06 PO it is for)
                   UNIQUE (creditor, reference)
bill_match_checks  APPEND-ONLY: bill, result, message, ordered/received/invoiced/
                   tolerance cents, actor, checked_at   (every answer MOD-06 gave)
bill_match_releases APPEND-ONLY: bill, check, reason, actor  (a held verdict released)
payment_runs       message_id (the pain.001 MsgId), execution_date,
                   FROZEN debtor name/IBAN/BIC, executed_at, discarded_at,
                   submitted_at, rejected_at, banking_order_id, bank_status
                   (the last four only when PS-12 Banking is wired)
payment_run_items  run, bill, position, end_to_end_id, amount_cents,
                   FROZEN creditor name/IBAN/BIC and remittance, active
                   UNIQUE (bill) WHERE active = 1   ← pay-once, in the schema
```

**Money** is integer cents everywhere; euros exist only at the rendering
edge. Totals per invoice are derived as:

- line net = `round(quantity × unit_price_cents)` — *per-line* rounding
  (3 × €0.33 nets €0.99, not 3 × €0.33-rounded), half up, computed in
  integers from the quantity's four decimals: exactly what the e-invoice
  states and a recipient recomputes (BT-131),
- VAT = `round(sum of line nets at a rate × rate / 100)` — computed once
  per rate on the tax base,
- gross = net + VAT.

Quantities take **at most four decimals** (`422` otherwise, and a draft saved
with more is refused at finalize): the e-invoice states four, so that is what
the amount is computed from. Line nets used to be rounded in binary floating
point, which put about one decimal quantity in a thousand a cent low
(0.29 × €0.50 → €0.14). An invoice **keeps the rule it was finalized under**
(`line_rounding`): everything issued before the switch stays `float`, because
its amounts were sent, paid and booked, and an issued invoice does not change;
its credit notes, exports and report rows follow it. `test/money.test.ts` holds
the decimal rule to an independent BigInt computation over 160,000 quantities
and prices, and pins that an upgrade leaves issued invoices as they were.

**Stored status** is only ever `draft`, `sent` or `cancelled` (enforced
by CHECKs). The API reports the *derived* status `paid` for a sent
invoice whose payments cover the gross total, payment status
(`unpaid` / `partially_paid` / `paid`) from the sum of payments, and
`overdue` from `due_date < today` — none of these exist as columns.

**Business dates are days in `BUSINESS_TIMEZONE`** (Europe/Berlin unless set,
`server/business-date.ts`): "today" for an issue date nobody entered, for
overdue and for dunning, in the API and in the report views alike.
Timestamps (`created_at`, `cancelled_at`) stay UTC instants. In UTC it is
yesterday until 01:00 or 02:00, so an invoice finalized at 00:30 on 1 January
used to be dated, and numbered, in the old year. The day an invoice is
cancelled is **stored** as `cancelled_on`, like an issue date: it is the date
of the cancellation document and of its reversal in the export, and a later
change of the zone must not move it (`test/business-date.test.ts`).

The payables side follows the same rule: a bill has no status column
either. `open` / `scheduled` / `paid` / `cancelled` is derived from
`paid_at`, `cancelled_at` and whether a live payment-run item points at
it, and a run's `created` / `submitted` / `executed` / `rejected` /
`discarded` from its timestamps.

One value beside them is **stored** rather than derived, and deliberately:
`bank_status` is PS-12's own word for the order. Nothing in this database can
recompute "the bank refused it" — that is the bank's fact, not ours. It also
carries the distinction that matters most: `failed` means the conversation with
the bank broke and whether the file arrived is **unknown**, so the run stays
`submitted` and its bills stay scheduled. `partial` means the bank refused some
of the transfers; which ones is stored on the items (`bank_status`), for the
same reason. Releasing bills whose file may be
sitting in a bank's queue is how the same invoice gets paid twice.

### Published reporting views (`report_*`)

The five tables above are **private**. What other software may read is the
set of `report_*` views this module publishes in the same database — its
reporting contract. The tables stay free to be refactored; the views are the
promise. Full stance and rules:
[`docs/REPORTING-CONTRACT.md`](../../docs/REPORTING-CONTRACT.md).

| View | One row per | Key |
| ---- | ----------- | --- |
| `report_invoices` | non-draft invoice — dates, status, customer name and VAT id, net/VAT/gross, paid, outstanding, days overdue | `invoice_number` |
| `report_invoice_lines` | invoice line, with `line_net_cents` and `unit_code` | `invoice_number` + `line_position` |
| `report_payments` | payment, joined to invoice number and customer | `payment_id` |
| `report_receivables_aging` | customer with an open balance, in the buckets current / 1-30 / 31-60 / 61-90 / 90+ | `customer_id` |

Three things the views guarantee:

- **Drafts never appear.** No number, no issue date, not a business fact yet.
- **Money matches this module's own arithmetic exactly** — per-line net
  rounding, VAT rounded once per rate — because a report that disagrees with
  the PDF is worse than no report. A test asserts a view total equals
  `computeTotals()` for the same invoice.
- **Cancelled invoices are included and marked on every row-level view**, so a
  report can filter them instead of silently missing issued numbers:
  `report_invoices` and `report_invoice_lines` carry `status` /
  `is_cancelled`; `report_payments` carries `invoice_status` /
  `invoice_is_cancelled` (disambiguated — that view already holds
  payment-level fields). Without the flag on the line view, a plain
  `SELECT SUM(line_net_cents) FROM report_invoice_lines` would silently count
  cancelled revenue. Cancelled invoices are excluded from
  `report_receivables_aging` — a cancelled invoice is not a receivable.

The views are `DROP VIEW IF EXISTS` + `CREATE VIEW` on every open in
`server/db.ts` — no table changes, no data changes. They are rebuilt rather
than created-if-absent so a column added to the contract actually reaches a
database that already ran the migration; a view holds no data, so rebuilding
costs nothing. To read them, point MOD-08 Reporting Suite (or `sqlite3`) at the
database file. `modules/registry.json` marks this module
`publishesReportViews`, so provisioning MOD-08 with `--source-db
mod-04-invoice-billing` sets `SOURCE_VIEWS_ONLY=true` automatically and MOD-08
never sees the tables above.

## Invoice numbering rules

- Format: `INV-<year>-<seq>` with a 4-digit zero-padded sequence,
  e.g. `INV-2026-0001`.
- One independent sequence per year, driven by the `invoice_counters`
  table. The year is the year of the **issue date** — today in the
  business time zone when finalizing names none.
- A number is assigned in the same SQLite transaction that flips a draft
  to `sent` ("finalize"). Drafts have no number — a CHECK constraint
  makes a numbered draft impossible.
- Deleting a draft therefore never creates a gap; sent invoices cannot
  be deleted at all (409).
- Cancelling keeps the number and records a timestamp, its business day
  and the reason; the cancellation appears in the customer ledger as a
  balancing credit on that day.
- The tests prove the sequence 1..last_seq exists exactly once per year
  even when several drafts are finalized concurrently.

## Lifecycle

```
draft ──finalize──▶ sent ──payments cover gross──▶ paid   (derived)
  │                   │
  delete (ok)         ├──credit note (-GS1, -GS2 …)──▶ sent, owes less
                      └──cancel (keeps number)──▶ cancelled
```

- Drafts: fully editable, deletable, no number, never on a statement.
- Sent: immutable (edits → 409), accepts payments, appears in the ledger.
- Paid: derived, not a stored state — payments minus what was taken back equal gross.
- Cancelled: keeps its number; no edits, deletes or payments (409).
  A wrong invoice = cancel + issue a new one.
- Credited in part: a partial credit note takes back part of a correct
  invoice (see [Partial credit notes](#partial-credit-notes-teilgutschriften));
  a credited invoice is not cancelled on top (409).
- **"Send" means mark-as-sent.** There is no email integration — this
  module has zero external services. Download the PDF and deliver it
  however you like.

## Features

- **Invoice list** — search on number/customer, status filter (incl.
  derived `paid` and an overdue-only view), overdue rows highlighted.
- **Invoice editor** — drafts only: customer, payment terms, note, line
  items with live derived totals (same shared money code as the server).
- **Detail view** — VAT summary per rate, payment history, record
  payment (overpayment rejected with 422), finalize / cancel / delete
  according to state, PDF download.
- **PDF export** — letterhead-style A4: 0815 monogram, seller block,
  customer block, line table, VAT summary, payment terms and bank
  details. Drafts render with a "NOT A VALID INVOICE" marker; cancelled
  invoices print as cancelled with their kept number.
- **Languages** — screens are in English and German, in the reader's language
  ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). The PDFs of invoices, credit
  notes and cancellations and the mail that announces an invoice follow
  `DEFAULT_LANGUAGE`; an issued invoice keeps the language it went out in, and
  its credit notes speak that one too. Dunning letters and mails are German: so
  are the texts of the levels the company writes itself. The e-invoice XML is the
  same in every language.
- **Customers** — CRUD with validation; deletion refused (409) once a
  customer has invoices.
- **Customer ledger** — per-customer statement: invoices, cancellations
  and payments in chronological order with a running balance; the final
  balance always equals total invoiced minus total paid.
- **Bills** — what we owe: creditor, their invoice number, gross amount,
  due date, derived status, and the tick boxes that turn a selection
  into a bank file. Open / overdue / scheduled totals above the list.
- **Creditors** — who we pay and into which account, with the IBAN
  validated on entry (country, length, check digits) and the BIC
  optional, as SEPA allows.
- **Payment runs** — every `pain.001` file produced, with its message
  id, control sum, the transfers inside it, a download button, and the
  two ends: mark executed (settles its bills) or discard (releases
  them).
- **E-invoices** — XRechnung 3.0 (XML), ZUGFeRD (PDF/A-3, EN 16931) and the
  Austrian ebInterface 6.1 (XML, for e-Rechnung.gv.at) for every issued invoice, and for a cancellation as a credit note; the detail
  view lists exactly what is still missing, by EN 16931 business term.
- **Dunning** — overdue invoices with the reminder each needs next, level by
  level; every notice that goes out is stored and its letter stays
  downloadable as sent. Optional email through PS-03.
- **Exports** — the issued invoices of a period as a DATEV Buchungsstapel or a
  BMD NTCS booking import.
- **Settings** — the seller (letterhead, bank account, XRechnung contact and
  register data) and the DATEV / BMD settings. Everyone with a level may read
  them; saving needs **`manage`**. Every field shows where its value comes
  from; every save records who and when.
- **Auth** — a local staff login from env vars, everybody's own with PS-01; signed session
  cookie naming a row in this database, so signing out ends it (HttpOnly, SameSite=Lax,
  optional Secure).

## Configuration

All via environment variables (see [`.env.example`](.env.example)). The
`SELLER_*` values are **starting values only**: the seller is maintained on
the Settings screen by whoever holds `manage`, and what is saved there wins (see
[E-invoices](#e-invoices-xrechnung-and-zugferd) and
[`docs/E-RECHNUNG.md`](../../docs/E-RECHNUNG.md)).

| Variable            | Default                | Purpose                                  |
| ------------------- | ---------------------- | ---------------------------------------- |
| `PORT`              | `3004`                 | API / production server port             |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)          |
| `BUSINESS_TIMEZONE` | `Europe/Berlin`        | IANA zone business dates are days in (issue, due, cancellation, overdue). An unknown zone stops the start |
| `ADMIN_USERNAME`    | `admin`                | Login user                               |
| `ADMIN_PASSWORD`    | `admin`                | Login password — **change in prod**      |
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for the session cookie          |
| `SESSION_TTL_HOURS` | `12`                   | Session lifetime                         |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS                  |
| `SELLER_NAME`       | `0815software GmbH`    | Letterhead: seller name                  |
| `SELLER_ADDRESS`    | *(example address)*    | Letterhead: address, `\|`-separated lines |
| `SELLER_VAT_ID`     | `ATU00000000`          | Letterhead: seller VAT id                |
| `SELLER_IBAN`       | *(example IBAN)*       | PDF footer **and the debtor account of every payment file**; e-invoices refuse the example |
| `SELLER_BIC`        | `EXAMPLEX`             | PDF footer: BIC; the debtor agent when set. E-invoices and payment files refuse `EXAMPLEX`: set the real one, or set it empty |
| `SELLER_STREET` · `SELLER_POSTCODE` · `SELLER_CITY` · `SELLER_COUNTRY` | *(read from `SELLER_ADDRESS`)* | E-invoice: structured seller address (BT-35/38/37/40) |
| `SELLER_TAX_NUMBER` | —                      | E-invoice: German Steuernummer (BT-32)   |
| `SELLER_REGISTRATION` | —                    | E-invoice: register number, e.g. `HRB 12345` (BT-30) — needed without a VAT id |
| `SELLER_IDENTIFIER` | —                      | E-invoice: seller identifier with its ISO 6523 scheme, e.g. `0088:4000001000005` (GLN, BT-29) — identifies a seller without VAT id or register number |
| `SELLER_CONTACT_NAME` · `SELLER_PHONE` · `SELLER_EMAIL` | — | E-invoice: seller contact — mandatory for XRechnung (BT-41/42/43) |
| `SELLER_EINVOICE_ADDRESS` | *(`SELLER_EMAIL`)* | E-invoice: seller electronic address (BT-34) |
| `SELLER_LEGAL_INFORMATION` | — | Geschäftsbriefangaben: registered office, register court, managing directors (§ 35a GmbHG, § 14 UGB). Footer of invoices and dunning letters; BT-33 in the XML |
| `PROCUREMENT_URL` | — | MOD-06 Procurement: match bills naming a PO before they are paid |
| `READING_URL` | — | PS-15 Document Reading: read a supplier invoice (e-invoice, PDF, scan) into the bill form |
| `READING_TIMEOUT_SECONDS` | `90` | How long one reading may take (10–3600); a stack with models on its own server sets 720 |
| `INTEGRATION_URL` | — | PS-05 Integration Hub: collect supplier invoices from a mailbox, once switched on in Settings (needs `PLATFORM_SERVICE_TOKEN`) |
| `TIME_TRACKING_URL` | — | MOD-11 Time Tracking: take an employee's approved expense claim over as a bill, and report back when it is paid |
| `MCP_ALLOWED` | `true` | `false` forbids switching the MCP server on ([MCP tools](#mcp-tools)) |

The server prints a warning on startup while the default password is in
use. The dev server does not load `.env` files by itself — export the
variables in your shell or use `node --env-file`.

The shipped `SELLER_IBAN` is a placeholder whose check digits do not
add up, deliberately: until it is replaced with the real account, the
payables screens say so and refuse to build a payment file at all. An
installation cannot pay anyone from an account nobody configured.

## API

All routes under `/api`, JSON in/out, session cookie required except for
`POST /api/login` and `GET /api/health`. Money in/out is integer cents.

```
POST   /api/login                      {username, password} → session cookie
GET    /api/auth-mode                  local or SSO — which credentials to name
POST   /api/logout
GET    /api/me

GET    /api/customers                  ?search= → customers + invoice_count
POST   /api/customers                  {name, email?, vat_id?, address?}
GET    /api/customers/:id
PUT    /api/customers/:id
DELETE /api/customers/:id              409 if the customer has invoices
GET    /api/customers/:id/ledger       statement with running balance

GET    /api/invoices                   ?search=&status=&overdue=1&limit=&offset=
                                       (status: draft|sent|paid|cancelled — derived)
                                       → {invoices, total, limit, offset, today}
POST   /api/invoices                   {customer_id, payment_terms_days?, note?,
                                        delivery_date?, period_start?, period_end?,
                                        lines: [{description, quantity, unit?,
                                                 unit_price_cents, vat_rate}]}
GET    /api/invoices/:id               lines, VAT breakdown, payments, derived state
PUT    /api/invoices/:id               drafts only — sent invoices → 409
DELETE /api/invoices/:id               drafts only — sent invoices → 409
POST   /api/invoices/import-delivery-note  {delivery_note_number} — bill one MOD-17 delivery (501 without ORDERS_URL)
POST   /api/invoices/:id/finalize      {issue_date?} draft → sent, assigns number
POST   /api/invoices/:id/cancel        {reason} — keeps the number (409 once credited)
POST   /api/invoices/:id/credit-notes  {reason, lines, issue_date?} — partial credit note
GET    /api/invoices/:id/credit-notes/:noteId/pdf   the credit note as a PDF
POST   /api/invoices/:id/payments      {amount_cents, date?, note?}
                                       overpayment → 422
POST   /api/invoices/:id/payments/:paymentId/reversals
                                       {kind: correction|returned, reason, amount_cents?, date?}
                                       take a payment back (manage); more than is left → 422
POST   /api/invoices/:id/pay           collect the open balance via PS-08 — 501 without
                                       PAYMENTS_URL; 409 while one is processing, or when
                                       the open amount changed before the charge
GET    /api/invoices/:id/online-payments  the PS-08 payments started for it: status, booked, problem
GET    /api/invoices/:id/pdf           the PDF as issued (stored like the formats below); a draft's preview
                                       ?document=cancellation — its cancellation
                                       ?view=account — with payments / cancelled, drawn now, never stored
GET    /api/archive                    copies in PS-06: {configured, archived, waiting, failing, last_error}
GET    /api/invoices/:id/einvoice      what XRechnung / ZUGFeRD / ebInterface would still refuse —
                                       for a draft as if sent now; the customer's format;
                                       the files already delivered (issued: sha256, who, when)
GET    /api/invoices/:id/xrechnung.xml ?document=cancellation · ?credit_note=<id>
GET    /api/invoices/:id/ebinterface.xml  ebInterface 6.1; ?document=cancellation · ?credit_note=<id> (CreditMemo)
GET    /api/invoices/:id/zugferd.pdf   PDF/A-3 with factur-x.xml; same parameters
                                       (each: stored at the first download, then served
                                       unchanged; ETag = the stored SHA-256)
GET    /api/einvoice-config            the seller as e-invoices see it + what is missing

GET    /api/dunning                    overdue invoices, where each stands (derived), the levels
POST   /api/invoices/:id/dunning-notices   issue the next notice if due (409 otherwise)
POST   /api/dunning/run                every due notice at once (manage)
GET    /api/dunning-notices/:id/pdf    the letter, as it went out
GET    /api/dunning-settings · PUT (manage)   levels, days between notices, interest rate

GET    /api/recurring                  templates, each with due periods (derived)
POST   /api/recurring · PUT/DELETE /api/recurring/:id   (409: start locked / has history)
POST   /api/recurring/:id/generate     a draft per due period, at most once each
POST   /api/recurring/run              every template at once (manage)

GET    /api/settings/seller            the seller: each field, its value and source
PUT    /api/settings/seller            the admin's overrides — empty falls back
GET    /api/accounting-settings        DATEV / BMD settings + suggested accounts
PUT    /api/accounting-settings
GET    /api/exports/datev.csv          ?from=&to=&payments=1 — EXTF Buchungsstapel
GET    /api/exports/bmd.csv            ?from=&to= — BMD NTCS booking import

GET    /api/payment-config             the debtor account + whether it is usable

GET    /api/creditors                  ?search= → creditors + bills + open total + bank_hold
POST   /api/creditors                  {name, iban, bic?, note?} — IBAN validated
GET    /api/creditors/:id              … + bank_hold {changed_at, changed_by, held_until} | null
GET    /api/creditors/:id/history      → {history} newest first: event, field, old/new value, actor, at
PUT    /api/creditors/:id              {name, note?} — 422 if iban/bic differ from the stored account
PUT    /api/creditors/:id/bank-account {iban, bic?} — manage; holds the creditor's bills (below)
POST   /api/creditors/:id/bank-account/confirm   manage, not the person who changed it; 409 otherwise
DELETE /api/creditors/:id              409 if the creditor has bills

GET    /api/bills                      ?search=&status=&overdue=1&limit=&offset=
                                       (status: open|scheduled|paid|cancelled — derived)
                                       → {bills, total, limit, offset, totals, today};
                                       totals cover every bill, not the page
POST   /api/bills                      {creditor_id, reference, amount_cents,
                                        due_date, issue_date?, remittance?, note?,
                                        po_number?, net_cents?, lines?}
                                        lines: [{description, net_cents, item_id?,
                                        quantity?, unit_code?, unit_price_cents?, vat_rate?}]
                                        — on PUT: omitted keeps them, [] removes them
                                        document?: {content_base64, filename} — the original,
                                        kept with the bill; must be the file of document_sha256
POST   /api/bills/:id/documents        {content_base64, filename} — add the original later
GET    /api/bills/:id/documents/:documentId   the file as it arrived
GET    /api/bills/:id
PUT    /api/bills/:id                  open bills only — scheduled/paid → 409
DELETE /api/bills/:id                  never-run open bills without an original → else 409
POST   /api/bills/:id/cancel           open only — kept, never deleted
POST   /api/bills/:id/mark-paid        settled outside a run; scheduled → 409
POST   /api/bills/:id/check-match      ask MOD-06 again (501 without PROCUREMENT_URL)
POST   /api/bills/:id/release-match    {reason} — pay a held bill anyway (manage)
POST   /api/bills/read                 {content_base64, content_type, filename} → {extraction,
                                        proposal} — PS-15 reads, nothing saved (501 without READING_URL)
GET    /api/bills/incoming             ?state=waiting|duplicate|billed|set_aside&limit=&offset= — what came in
                                        by mail, counts per state, the last poll (edit)
GET    /api/bills/incoming-mails       mails nothing could be taken from, and why (edit)
GET    /api/bills/incoming/:id/file    the document as it arrived (edit)
POST   /api/bills/incoming/:id/read    like /api/bills/read, for this document
POST   /api/bills/incoming/:id/set-aside  {reason}; /reopen puts it back
                                        (POST /api/bills with {incoming_id} makes a bill of it)
GET    /api/expense-claims             MOD-11's approved claims to pay by transfer, the bills they became,
                                        and the paid reports MOD-11 has not confirmed (sent again here)
POST   /api/bills/import-expense-claim {claim_number} → the bill (201), or the one it already became (200);
                                        501 without TIME_TRACKING_URL
GET    /api/settings/bill-reading      {model, available} — which model may read documents
PUT    /api/settings/bill-reading      {model: null|tier:small|tier:medium|tier:large|anthropic|openai|gemini|ollama|kimi} (manage)
GET    /api/settings/bill-mailbox      the settings, PS-05's mailboxes, the last poll and its error (manage)
PUT    /api/settings/bill-mailbox      {enabled, connection_id, poll_seconds, retention_days} (manage)
POST   /api/settings/bill-mailbox/test log in and count, changes nothing (manage)
POST   /api/settings/bill-mailbox/poll read it now (manage)

GET    /api/payment-runs               the runs + the debtor config
POST   /api/payment-runs               {bill_ids: [], execution_date?} → the run
GET    /api/payment-runs/:id           the frozen transfers inside it
GET    /api/payment-runs/:id/sepa.xml  THE FILE — pain.001.001.09, as a download
POST   /api/payment-runs/:id/submit    send it to the bank via PS-12 (BANKING_URL)
POST   /api/payment-runs/:id/refresh   re-read the bank's word on a sent run
POST   /api/payment-runs/:id/mark-executed  the bank executed it → bills settled
POST   /api/payment-runs/:id/discard   not uploaded → bills back to open
POST   /api/payment-runs/:id/release   outcome unknown, bank says it never got it → bills back to open

GET    /api/receivables/suggestions    what arrived, matched to open invoices
POST   /api/receivables/apply          record what a human confirmed
```

The last two answer **501 without a bank connection**, which is not a failure:
a payment is recorded on the invoice itself, exactly as it always was.

The two lists that grow — invoices and bills — are paged: `limit` defaults to
50 and may be at most 200, `offset` starts at 0, and `total` counts every row
the search and filters match. A limit outside 1–200 or a non-integer is a 422,
never clamped. Status, open amount and "overdue" are derived in SQL (the same
rounding as `shared/money.ts`, pinned by `test/paging.test.ts`), so a filter
on them runs before the page is cut. Customers, creditors, recurring templates
and payment runs stay whole: they are master data or a few deliberate acts a
month, and the invoice and bill forms pick from the full customer and creditor
lists.

Validation failures return `422` with `{error, details: [{field,
message}]}`; state conflicts (editing/deleting a sent invoice, paying a
draft, double-cancelling) return `409`.

## Scripts

| Script            | What it does                                            |
| ----------------- | ------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch)                             |
| `npm run dev:web` | Vite dev server with `/api` proxy                       |
| `npm run seed`    | Create/seed the SQLite database (skips non-empty DBs)   |
| `npm run build`   | Type-check (client + server) and build both to `dist/`  |
| `npm start`       | Run the production server (serves API + built client)   |
| `npm test`        | Invariant + API tests (Vitest, in-memory SQLite)        |

The tests prove the properties that matter: gapless sequential numbering
across concurrent finalizations, sent-invoice immutability (409),
per-line rounding and mixed-VAT totals (incl. 3 × €0.33), payment status
transitions with overpayment 422, ledger running balance = invoiced −
paid, cancelled invoices keeping their numbers, a valid `%PDF` response,
and 401 everywhere without a session. `test/report-views.test.ts` covers the
published contract: the views exist with exactly the documented columns,
drafts are excluded, a view's totals equal `computeTotals()` for the same
invoice, the aging buckets are correct *on* their boundaries, every published
line and payment row carries its invoice's cancellation state, and re-opening
a database rebuilds the views so an added column reaches an existing
deployment.

`test/sepa.test.ts` and `test/bills.test.ts` cover the payables half:
IBAN check digits, non-SEPA countries and the placeholders `SELLER_IBAN` and
`SELLER_BIC`; the SEPA character set; the exact bytes of a rendered `pain.001.001.09`
(golden file, element order included) and that rendering it twice is
identical; refusing to pay a bill that is already in a run, both through
the API and at the unique index; a run's frozen creditor surviving a
later IBAN correction; discard releasing the bills and never reusing a
`MsgId`; and mark-executed settling every bill in the run.

`test/dunning.test.ts` pins the reminder rules: levels in order with the
minimum gap, a payment ending the run, one notice per level at the unique
index, and a letter that renders byte-identical on every download.
`test/credit-notes.test.ts` pins the credit-note rules: its own numbering,
the per-rate cap on base *and* VAT (the rounding cent included), the
derived open amount, payment cap and paid status, no cancellation on top,
the ledger and reporting views agreeing, the export booking it on its own
date, and the 381 / CreditMemo against both schemas.
`test/recurring.test.ts` pins the recurring rules: month-end clamping
without drift, at most one draft per period (also at the unique index), a
deleted draft not being regenerated, bounded catch-up, the end date, the
start-date lock and the access levels.
`test/money.test.ts` pins the line rounding: decimal, half up, equal to an
independent BigInt computation for 160,000 quantities and prices; at most four
decimals, refused at the API and at finalize; and an upgrade leaving every
invoice issued before it at the amounts it was issued with, its credit notes
included. `test/document-archive.test.ts` pins that every issued document
reaches PS-06 once, byte for byte, after an outage or a late start as well,
and that it has to be kept there for the period of the seller's country, also
when it was archived before PS-06 knew retention.
`test/einvoice-pdf.test.ts` pins that the PDF says what the XML
says: texts in full, the quantity's four decimals, the seller's identifiers,
and names in letters the PDF font lacks shown without their accents.

## Deploy notes

This is an *internal* tool — put it behind your VPN or reverse proxy.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`), `COOKIE_SECURE=true` and your real
  `SELLER_*` values, and terminate TLS in front (Caddy/nginx).
- Not a fit for serverless platforms: SQLite wants a persistent filesystem.

## Platform integration (optional)

mod-04 can consume the shared [Platform Services](../../platform) through the
[`@0815software/platform-clients`](../../platform/clients) package. When the
matching `*_URL` env vars are set, **issuing an invoice** also:

- tells the customer via **PS-03 Notification Hub** that the invoice was
  issued (PS-03 carries no attachments, so the email carries no file),
- archives what the customer receives in **PS-06 File Storage** — its
  e-invoice in the format set on the customer, as every download serves it,
  else the PDF. Cancellations and credit notes go there too. What PS-06 did not
  take is kept in `archive_deliveries`, said on the Invoices screen and sent
  again every five minutes, with invoices issued before the archive was wired
  ([`server/document-archive.ts`](./server/document-archive.ts)). Each copy
  goes with the day it has to be kept until — eight years in Germany (§ 147
  AO, § 14b UStG), seven in Austria (§ 132 BAO), ten elsewhere, from the end of
  the year on the document (`server/retention.ts`) — and PS-06 lets nobody
  replace or delete it before. What it took without a day is sent once more.
  If it holds other bytes under that name (this database was restored from an
  older backup than PS-06), the screen says so and somebody has to look: neither
  copy is changed — and
- records an `invoice.issued` event on **PS-07 Audit Log**.

With `PAYMENTS_URL` set, `POST /api/invoices/:id/pay` collects an invoice's
open balance via **PS-08 Payments**; without it, that endpoint returns `501`
and nothing below runs ([`server/online-payments.ts`](./server/online-payments.ts)):

- **A payment that settles later is still booked.** The intent is kept in
  `online_payments` and re-read from PS-08 every minute and whenever the
  invoice is opened; once PS-08 says it succeeded it becomes a payment, named
  after the person who pressed "pay". Failed and cancelled intents book
  nothing. A PS-08 outage during a poll fails no read; it is asked again.
- **One intent, at most one payment.** The payment's `external_ref` is
  `ps08:<public_id>` under the UNIQUE index, so any number of polls cannot
  book it twice.
- **The customer pays on the provider's page.** With Stripe behind PS-08 the
  answer carries `payment.checkout_url`, the page to send the customer to. It
  is good for a day; "pay" hands out the same one while it is open, a new one
  after that or — with the old one closed — when the open amount has changed.
- **The button is on the invoice.** "Get payment link" shows the page's address to
  copy into a mail, and below it what became of every payment started. It is
  there only with `PAYMENTS_URL` set and something left to pay.
- **Checked before charging.** The intent is created, the open amount read
  again, and only then confirmed — a change in between (a payment typed in, a
  credit note) is a `409` with nothing charged. The idempotency key names the
  open amount and the attempt, so a double-click is one charge and a payment
  after a partial one is a new intent, not PS-08's `409`.
- **Money the invoice can no longer take is parked**, not booked as an
  overpayment: the row carries the problem for a person to resolve.

Pinned by `test/platform.test.ts` ("pay-an-invoice via PS-08").

With `NUMBER_URL` set, invoice numbers are sourced from **PS-10 Number**
(authoritative, gapless) instead of the local per-year counter. Pinned by
`test/ps10-numbering.test.ts`:

- **An outage of PS-10 stops issuing** — the one exception to "a service outage
  never fails the local operation": two counters for one sequence would issue
  a number twice. The answer is a `503` saying so; the invoice stays a draft.
- **A lost answer leaves no gap.** The draft is named to PS-10, which returns
  the number already drawn for it when asked again.
- **The invoice date decides the year**, not the clock of PS-10.
- **Switching over in the middle of a year** — in or out — goes on after the
  highest `INV-<year>-…` issued so far, whichever side counted it.

With `CUSTOMERS_URL` set, an imported customer is resolved against
**PS-11 Customers** — the stack's party master data — instead of being copied
blind, so this module and MOD-13 Offers mean the same customer. The resolved
party id is stored on the local customer row; unset, the module matches against
its own `customers` table as it always has.

With `BANKING_URL` set, a payment run can be **sent** to the bank over EBICS
through **PS-12 Banking** instead of downloaded and uploaded by hand — see
[Bills and the SEPA payment file](#bills-and-the-sepa-payment-file). This
module still holds no keys and speaks no bank protocol; it hands PS-12 the same
bytes the download serves, and PS-12 signs them. `BANK_CONNECTION` names which
of its connections to submit against (default `main`). Unset, the download is
the only path — which is the default and what most installations want.

Unlike every other hook here, **this one is not best-effort**: an error
propagates instead of becoming a warning, because a swallowed failure would
leave an operator believing a payment was sent.

### Incoming payments — the other direction, and equally optional

With `BANKING_URL` set, the same connection can be read back: what actually
arrived on the account, matched against invoices that are still open.
**Incoming payments** in the navigation shows the proposals; ticking one
records an ordinary payment on the invoice.

Three things are worth being explicit about, because they are what stops this
becoming a liability rather than a convenience.

**It is a convenience.** `POST /api/invoices/:id/payments` — a human typing the
amount — is the primary path and always will be. Without a bank connection the
screen says so and points back at the invoice; nothing about getting paid
depends on having one. This only removes the typing.

**The matching rules are this module's own.** They live in
[`shared/matching.ts`](shared/matching.ts), which imports nothing at all and
works on a `BankBooking` shape defined here, not on the platform service's
type. Taking PS-12's type would have quietly made receivables matching a
feature of having a platform. Bookings from a bank connection today; from a CSV
somebody exports, or a second source, without touching the rules.

**Nothing is recorded without a person.** `suggestions` proposes and `apply`
writes, deliberately as two calls. Every proposal carries HOW it was matched —
the payer quoting the invoice number is not the same evidence as "this is the
only open invoice for that amount", and the screen starts the two weak kinds
unticked. Ambiguity is reported rather than resolved: two open invoices for the
same amount is ordinary, and "the oldest" is a tie-break that would be wrong
about half the time.

What it does handle without asking: a collective payment naming several
invoices is spent across them in order, and what is left over stays on the list
until it is placed; a booking in another currency is listed, never proposed; a part payment is proposed as a part
payment; a debit and a reversal are never proposed at all.

**A payment is taken back, never edited.** A payment on the wrong invoice, a
mistyped amount, a returned direct debit: *Take back* on the invoice (level
`manage`) writes a reversal beside the payment, with the reason and the person.
A `correction` says the entry was wrong — a bank booking behind it is offered
again; `returned` says the money went back. Open amount, dunning, statement,
reporting views and the bookkeeping export follow, since all are derived. What
is refunded in PS-08 is taken back by itself within hours. A reversal on the
bank account is listed under incoming payments, never booked without a person
(`test/payment-reversals.test.ts`).

**One arrival is recorded once, and never for more than it brought.**
`payments.external_ref` holds the booking's identity, UNIQUE per invoice — one
transfer may settle several — and the sum recorded from a booking is checked
against its amount in the transaction that writes. The identity is built from
what the *bank* said — not from the row that delivered it, because a statement
can be re-read from its stored bytes and row ids change underneath. Where the
bank writes `NONREF` or `NOTPROVIDED` it gave no reference; then it is the
movement itself plus the bank's statement id (`test/matching.test.ts`,
`test/receivables.test.ts`).

With `AUDIT_URL` set, every payment-run event — `payment_run.created`,
`payment_run.submitted`, `payment_run.outcome_unknown`,
`payment_run.partly_rejected`, `payment_run.rejected`, `payment_run.executed`,
`payment_run.discarded`, `payment_run.released`, with the message id, the transfer count and the
total — is recorded on **PS-07 Audit Log**. Money leaving the company is what
an audit log is for, and without a bank connection the file itself lives only
in whoever downloaded it, so the trail has to be in the stack. Unset, nothing
is sent and the runs are their own record.

### The seller letterhead

The `SELLER_*` env vars are the fallback, not the source of truth. With
`CUSTOMERS_URL` set, this module reads PS-11's `self` party — the stack owner's
own record — at boot and refreshes it every five minutes
(`SELLER_REFRESH_MS`), so the name, address and VAT id printed on invoice PDFs follow
a change made once in PS-11 rather than needing two `.env` edits and a redeploy.
Precedence is per field: anything the `self` party leaves blank falls back to the
env, so a half-filled party cannot blank a letterhead, and an unreachable PS-11
leaves the env in charge. The module never writes the seller back — one
authority. See `server/seller.ts`.

Above both sits the **Settings** screen (saving needs `manage`): a field saved there wins over
PS-11 and the env — except the fields PS-11 carries, which stay read-only while
`CUSTOMERS_URL` is set, so there is still one place to change the company
name. A PS-11 refresh never undoes an admin's save; both are inputs to the
same computation (`server/seller-settings.ts`).

Every call is best-effort — a downstream outage is logged and never fails the
invoice — and entirely opt-in: with the URLs unset (`NOTIFICATION_URL`,
`FILES_URL`, `AUDIT_URL`, `PLATFORM_SERVICE_TOKEN`) the module behaves exactly
as before, standalone, with no outbound calls. See `server/platform.ts`.

## E-invoices: XRechnung and ZUGFeRD

From **1 January 2027** a German business whose previous-year turnover exceeded
**€800,000** must issue its domestic B2B invoices as e-invoices (§ 14 UStG as
amended by the Wachstumschancengesetz); everyone else follows on 1 January
2028, and every business must already be able to receive them. A PDF by email
is not an e-invoice. This module issues both formats the law accepts in
practice:

| Format | What it is | Download |
| ------ | ---------- | -------- |
| **XRechnung 3.0** | EN 16931 with the German CIUS (KoSIT), CII syntax — required by German public bodies | `GET /api/invoices/:id/xrechnung.xml` |
| **ZUGFeRD 2.x / Factur-X, profile EN 16931** | a PDF/A-3 a person reads, with the same XML embedded as `factur-x.xml` | `GET /api/invoices/:id/zugferd.pdf` |
| **ebInterface 6.1** | the Austrian format (AUSTRIAPRO) — for e-Rechnung.gv.at and Austrian recipients; carries the federal supplier number and order reference | `GET /api/invoices/:id/ebinterface.xml` |

Both come from **one model and one renderer** (`shared/einvoice.ts`), fed by
the invoice as issued (`server/einvoice-data.ts`). The money is this module's
own — per-line rounding, VAT once per rate — which is exactly what the
EN 16931 rules recompute, so the XML states the PDF's figures to the cent; and
the line amounts are rounded decimally from the quantity the XML states, so a
recipient recomputing quantity × price arrives at them too (see Money).

- **The PDF says what the XML says.** Descriptions, notes, the exemption
  reason, the buyer reference and the customer's name are wrapped by their
  measured width (the metrics of the Liberation fonts both PDFs use) and
  continue on the next page, rather than being cut off; quantities show the
  XML's four decimals, written like the amounts (`1.234,5`). The footer names
  the seller by VAT id, Steuernummer, register number and seller identifier,
  with its Geschäftsbriefangaben (§ 35a GmbHG, also written as BT-33), and the
  supplier number the customer assigned us stands beside the invoice number. Every letter WinAnsi has is shown as itself (Š, Ž, Œ); one it
  lacks, without its accent (Łódź as Lódz) — the XML carries it exactly
  (`test/einvoice-pdf.test.ts`).
- **Addressed to someone.** An e-invoice address is an email address, a
  Leitweg-ID (check digits verified) or a Peppol ID written `scheme:identifier`
  from the EAS code list; free text is refused, on save and before every file.
  A seller without VAT id or register number is identified by a seller
  identifier such as a GLN, or by the supplier number its customer assigned —
  both are BT-29, which BR-CO-26 accepts (`test/einvoice-rules.test.ts`).
- **Billed in its unit.** Every line has a unit of measure (BT-130), chosen
  in the editor from a list of UN/ECE Rec 20 codes (`shared/units.ts`):
  piece, hour, day, week, month, year, minute, lump sum, km, kg, t, m, m²,
  m³, l, kWh, set, pair. It goes into the XML (`unitCode`), ebInterface
  (`Unit`) and after the quantity on the PDF ("7,5 h"). A line that names
  none, and every line from before, is a piece (C62), as it always went out.
  The golden case `units` carries every code past the validators
  (`test/units.test.ts`).
- **Paid into a real account.** An invoice names the seller's IBAN only when
  it is a SEPA IBAN whose check digits match, and a BIC only when it is one;
  the example values the module starts with are refused by name. A credit
  note names no account and is not held up by one. XRechnung's contact phone
  needs three digits (`test/einvoice-rules.test.ts`).

- **Refused rather than wrong.** A file is only produced when it would
  validate. Otherwise `422` lists every missing field with its business term
  (`BT-49: XRechnung requires the buyer electronic address …`), and the
  invoice screen shows the same list before anyone downloads. The check is
  held to the real artefacts: every case of a matrix (VAT category × seller
  identification × buyer × credit note, `test/einvoice-matrix.ts`) that it
  does not refuse is validated with Mustang in CI
  (`.github/workflows/einvoice-validation.yml`); the probes from the review
  that used to slip through are pinned in `test/einvoice-rules.test.ts`.
- **Checked before sending.** A customer can be set to the e-invoice format it
  receives. A draft for that customer is refused at finalize while it would
  not render in that format — before a number is drawn — because once sent,
  nothing in it can be completed. The draft screen lists what is missing for
  every format (`test/einvoice-readiness.test.ts`).
- **Frozen at issue.** Finalizing copies seller and buyer into the invoice.
  The first download of a format then stores the file itself, with its
  SHA-256 and the renderer version, and every later download serves exactly
  those bytes — whatever changes in the renderer later
  (`test/issued-documents.test.ts`). Invoices issued before freezing existed
  read today's master data until their first download (`parties_frozen: false`).
- **The PDF is a document too.** The plain PDF of an invoice, a credit note or
  a cancellation is stored at its first delivery like the formats above, and
  shows the invoice as issued. PAID, BALANCE DUE and CANCELLED are printed only
  on `?view=account`, a statement of today that is never stored.
- **A dunning letter keeps its parties.** Seller and customer are frozen into
  the notice the day it goes out (`test/dunning.test.ts`); one from before that
  prints the parties of its invoice.
- **0 % needs a reason.** A draft with 0 % lines names its VAT category —
  `E` exempt (with the legal ground), `AE` reverse charge, `K` intra-EU supply,
  `G` export, `Z` zero-rated, `O` not subject — and the reason is printed on
  the PDF and written to the XML. Reverse charge across a border needs both
  VAT ids; at home (§ 13b UStG) the seller's Steuernummer and the customer's
  register number do, as BR-AE-02 allows.
- **A cancellation is a document.** A cancelled invoice keeps its original
  e-invoice; its cancellation is a credit note (type 381, number
  `<invoice>-ST`) referring to it — `?document=cancellation`. It calls
  itself a Stornorechnung, a partial credit note a Rechnungskorrektur, never
  a "Gutschrift", which in German VAT law is the recipient's own invoice.
- **Validated outside this repository.** Every case in
  `test/einvoice-cases.ts` passed Mustang (EN 16931 + XRechnung 3.0
  schematron, veraPDF for PDF/A-3b) before its golden file was committed; the
  suite pins those bytes and checks the Factur-X XSD on every run, for the
  matrix too. `npm run einvoice:validate` repeats the external check for the
  golden cases and the matrix (needs Java); CI runs it on every MOD-04 change.

What to set up, field by field, and what is deliberately not covered:
[`docs/E-RECHNUNG.md`](../../docs/E-RECHNUNG.md).

## Dunning (Mahnwesen)

Overdue invoices with an open amount, and which reminder each needs next
(`server/dunning.ts`, the **Dunning** screen).

- **Derived, never stored: where an invoice stands.** Days overdue, the next
  level and from when it may go out are computed on every read from the due
  date, the payments and the notices already sent. A payment takes the
  invoice off the list with nothing to reset.
- **Stored, append-only: a notice that went out.** Level, open amount, fee,
  interest, the text and who issued it — the letter
  (`GET /api/dunning-notices/:id/pdf`) is rendered from that record and comes
  out the same on every download. One notice per level and invoice is a
  database constraint, not only an application rule.
- **Level by level.** Defaults: *Zahlungserinnerung* from 7 days after the
  due date, *1. Mahnung* from 21, *2. Mahnung* from 35, and at least 10 days
  between two notices — an invoice 60 days late gets the reminder today and
  the next level later, never three letters at once. Up to four levels, each
  with its own text and fee.
- **Fees and interest are stated, not booked.** Mahnspesen and default
  interest appear on the letter and in the notice record, but are not added
  to the invoice: they are not part of the supply (and not subject to VAT).
  The interest rate is a setting, not a constant — the statutory B2B rate
  follows the base rate (§ 456 UGB: 9.2 points above it; § 288 BGB: 9
  points) and changes twice a year. Interest is simple, per day, on the open
  amount.
- **Who may do what.** Reading is `view`; issuing one notice is `edit`; a run
  over every due invoice and the levels themselves are `manage`.
- **Delivery.** With PS-03 wired the notice is emailed to the customer's
  address; with PS-07 it is recorded on the audit trail. Without either, the
  letter is downloaded and sent by hand.

Not covered: collection agencies and court reminders (Mahnklage /
gerichtliches Mahnverfahren), booking fees or interest as receivables, and a
scheduled automatic run — PS-02 can call `POST /api/dunning/run` on a schedule.

## Partial credit notes (Teilgutschriften)

When part of a correct invoice is taken back — goods returned, a price
reduced after a complaint, a service only partly delivered — **Credit note**
on the invoice issues a document of its own (`server/credit-notes.ts`).

- **Its own number and date.** `<invoice>-GS1`, `-GS2` … per invoice, issued
  at once, never edited or deleted. The VAT is corrected in the period of
  the credit note (§ 16 UStG-AT, § 17 UStG-DE), which is where the DATEV /
  BMD export books it.
- **Never more than was invoiced, per VAT rate** — base and VAT, across all
  credit notes. A rate the invoice does not carry cannot be credited. The one
  that takes the rest of a rate's base takes the rest of its VAT: two halves
  of 1.00 € at 19 % state 0.10 € and 0.09 €, together what was charged.
  Pinned by `test/credit-notes.test.ts` ("returns exactly the VAT charged").
- **Derived effect.** Owed = gross − credited − paid, on every read: the open
  amount, the payment cap, *paid*, *overdue*, dunning, the dashboard and the
  ledger all follow. Credited in full and unpaid is *sent* with nothing open.
  A credit after full payment leaves the customer in credit (negative
  ledger balance); the refund is a bank transfer outside this module.
- **Documents.** PDF, and as e-invoice a type-381 XRechnung / ZUGFeRD or an
  ebInterface CreditMemo naming the invoice (`?credit_note=<id>`).
- **Not with a cancellation.** A cancelled invoice cannot be credited; a
  credited one cannot be cancelled — credit the rest instead.
- **Who.** Issuing is `edit`; the actor is on the document and, with PS-07,
  on the audit trail.

## Recurring invoices (wiederkehrende Rechnungen)

The same invoice every month, quarter or year (`server/recurring.ts`, the
**Recurring** screen).

- **Drafts, never issued.** A template holds a customer, lines and terms plus
  a rhythm (first period start, interval, optional last start). Generating
  turns every period that has begun into a DRAFT for that **service period**
  (Leistungszeitraum, BG-14 in the e-invoice, *Delivery/Period* in
  ebInterface). It used to be dated to the period's first day with the
  period as a line of text in the note, which no recipient's software reads
  as a period. A person checks and sends it; numbering stays gapless.
- **At most once per period, by construction.** `recurring_runs` records
  which period produced which draft, UNIQUE (template, period). Generating
  twice, or two people at once, yields no doubles. A draft deleted by hand
  leaves its period done — it is not regenerated behind anyone's back.
- **Derived periods.** Period *n* starts *n* intervals after the start date,
  the day clamped to the month (31 Jan → 28 Feb → 31 Mar) — nothing chained,
  so nothing drifts. Which periods are due is computed on every read.
- **Bounded catch-up.** A paused template or a server that was off gets each
  missed period as its own draft, at most 24 per call.
- **Editing changes the future only.** Generated drafts are ordinary drafts.
  The start date is locked once a period is invoiced (409); a template with
  history is paused or ended, not deleted (409).
- **Who may do what.** Reading is `view`; templates and generating one are
  `edit`; *Generate all* (`POST /api/recurring/run`) is `manage` — PS-02 can
  call it on a schedule.

Not covered: usage-based lines, proration of a changed price within a
period, and sending the drafts automatically.

## Bookkeeping export: DATEV and BMD

**Exports** in the navigation turns the issued invoices of a period into the
file the tax adviser imports:

- **DATEV** — the DATEV-Format *Buchungsstapel* (EXTF 700, format version 13,
  all 125 columns, Windows-1252): one booking per invoice and VAT rate, debtor
  in Soll against the revenue account at the gross amount; a cancellation as
  the reverse booking on its own date; payments optionally against the bank
  account. The suggested accounts are the SKR03 / SKR04 automatic revenue
  accounts, so no BU key is needed. Reverse charge is split into at home
  (§ 13b UStG), EU and third country by the countries on the invoice, and a
  Kleinunternehmer's revenue has its own group, told by the legal ground
  (§ 19) — they belong on different lines of the VAT return. The 0 % accounts
  are suggestions to confirm with the adviser.
- **BMD NTCS** — the booking import with named columns: debtor, revenue
  account, numeric document number, gross amount with the VAT opposite, the
  BMD tax code per VAT group.

Account numbers belong to the adviser's chart, not to this module. Someone
with the `manage` level enters them, together with the DATEV Beraternummer / Mandantennummer and the
BMD Steuercodes, on **Settings**. The settings start from suggestions, every
one is editable, and an export that
needs an unconfigured account refuses with the list instead of guessing.
**Run the first file through the adviser's import preview.**

## Billing an accepted offer

`POST /api/invoices/import-offer` with `{ "offer_number": "AN-2026-0007" }` turns
an accepted offer from **MOD-13 Offers** into a draft invoice — the *IMPORT
OFFER* action in the invoice list. It is the module's one cross-module
dependency, and it is deliberately narrow:

- **The wire format is a contract, not an accident.** `shared/transfer.ts` defines
  a neutral document transfer — customer identity, line items, currency, VAT,
  totals — with none of MOD-13's ids, statuses or revision chain in it. The same
  file exists on the MOD-13 side.
- **The money is self-checking.** Every transferred line carries the net the
  source computed and the document carries the source's totals; this module
  recomputes both and **refuses the transfer if they disagree**, so a rounding
  difference between two modules can never become a wrong invoice. A per-line
  discount (which invoice lines cannot express) is folded into a single-quantity
  line at its exact net, with the arithmetic spelled out in the description —
  and so is an undiscounted line whose source net this module's decimal
  rounding would not reproduce, or whose quantity has more than four decimals.
- **It produces a DRAFT.** The operator still reviews and finalizes; nothing is
  issued behind their back.
- **It is idempotent on the offer number,** which is recorded on the invoice
  (`origin_offer_number`, unique among invoices that stand). A retry — or a double
  click — returns the first invoice with `200` instead of creating a second one.
  Once that invoice is cancelled the offer can be billed again; the new invoice
  names the one it replaces.
- **An offer is billed as a whole or by delivery, never both**
  (`test/import-delivery-note.test.ts`). An offer confirmed as an order in MOD-17
  could arrive here twice, as the offer and as its delivery notes. The delivery
  names its offer (`origin.offer`), and whichever way comes second is refused
  with `409`, naming the invoice that already bills it.
- **MOD-13 and MOD-17 are told what became of it, until they have taken it.**
  "Billed" and — when the draft is deleted or the invoice cancelled —
  "withdrawn" are rows of `source_reports`, written with the change itself and
  sent at once, then every five minutes while the other module is unreachable.
- **Only accepted offers.** MOD-13 refuses to export a draft, a merely sent, a
  rejected, a withdrawn or a superseded offer, and the reason is passed through.
- **Never a pipeline deal.** The same transfer shape can carry one — MOD-10
  exports deals so MOD-13 can quote them — and a deal validates perfectly well
  as a shape. Its money is the part that differs: one salesperson's estimate, at
  a rate the CRM did not choose, for something nobody has agreed to buy. This
  module refuses it explicitly and says to quote it first.
- **It is optional.** With `OFFERS_URL` unset the endpoint answers `501` and this
  module has no notion of offers at all. The full test suite passes either way.

The transport is isolated in `server/platform.ts` (`fetchOffer`) and the shape in
`shared/transfer.ts`, so re-pointing it at another source is a contained change.
See [`docs/CUSTOMER-MASTER-DATA.md`](../../docs/CUSTOMER-MASTER-DATA.md) for why
this exists and what it deliberately does not solve.

### Billing a delivery note (MOD-17)

When an order is delivered in parts, each delivery is billed on its own:
**Bill delivery note** in the invoice list, or
`POST /api/invoices/import-delivery-note` with
`{ "delivery_note_number": "LS-2026-0001" }`. It is the same hand-over as an
offer — the same transfer shape (kind `delivery`), the same self-checking
money, a DRAFT — for exactly the quantities on that delivery note, at the
order's prices. Idempotent on the delivery note number (recorded as
`mod-17-orders-delivery:LS-…`, so it can never meet an offer number); MOD-17
is then told the delivery was billed, and told again if that invoice goes away
(see above). Each route bills only its own kind: an offer
sent to the delivery route, or a delivery to the offer route, is refused.
With `ORDERS_URL` unset the endpoint answers `501`.

## Bills and the SEPA payment file

The other direction of the module: the bills your suppliers send you, and
the file that pays them. Record a bill, tick the ones to pay, and download a
**pain.001.001.09 SEPA credit transfer** — the ISO 20022 file every Austrian
and German online banking accepts as a payment upload, and the payload an
MBS / EBICS channel carries. Upload it, authorise it at your bank, come back
and mark the run executed.

```
creditor (IBAN validated)
   └── bill  ── select ──▶ payment run ── download ──▶ your online banking
        │                     │   │  └── send ──▶ PS-12 ──▶ the bank (optional)
        │              discard│   │mark executed ◀── the bank executes it
        ▼                     ▼   ▼
   mark paid / cancel     bills open again / bills paid
```

### Finanzamtszahlung

A payment to an Austrian tax office is an ordinary SEPA credit transfer with
three things added. `POST /api/payment-runs` takes `category_purpose: "TAXS"`
and applies it to every payment in the run.

**The mark goes on each transaction, not on the batch.** *Finanzamtszahlung in
EBICS* allows it in exactly one place — `<Purp><Cd>TAXS</Cd></Purp>` inside the
`CdtTrfTxInf` — and says coding it at batch level "ist nicht vorgesehen" *even
when every payment in the batch is one*. The run-wide flag here is an operator
convenience; the code still lands per transfer, so a run may hold a tax payment
beside an ordinary supplier payment.

**The remittance is PSA's published format**, shipped and pinned to every
example in both documents:

```
(\d{2}(\d{2}(/?\d{2})?)?([-+](0|([1-9]([0-9]{0,10})?))[A-Z]{1,3})+)+
```

A period — `YY`, `YYMM`, `YYMMDD` or `YYMM/MM` — then amounts in cents, `+` a
liability and `-` a credit, each with a one-to-three letter kind of tax, all
repeated: `0811+676850L+176800DB+23601DZ0810-563910U`.

**The 9-digit Ordnungsbegriff travels in `EndToEndId`** — the tax account the
office books against — so a TAXS run uses the bill's reference verbatim rather
than prefixing it with the bill id, and its check digit is verified. There is
deliberately no check that the office number matches the IBAN: after the 2020
mergers a tax number outlives its office, and the specification says such
checks "sind daher auszubauen".

`shared/finanzamt.ts` carries all 35 collection accounts from the
specification's annex, so a creditor row says which office an IBAN belongs to.
It is a **hint, not a gate**: the annex is marked "NICHT NORMATIV" and warns
the list changes, and blocking a payment to a newly created office would be the
worse failure. Every IBAN in it is check-digit verified by its own test, since
a transcription slip there would misroute a tax payment.

`AT_TAXS_REMITTANCE_PATTERN` overrides the format check for a bank stricter
than PSA. It replaces that check only — the 140-character cap, the empty
remittance refusal and the check digit stand either way.

One inconsistency to know about, because it will be reported as a bug: the
specification's own §4 narrative example uses tax account `023765641`, which
does **not** satisfy the check-digit rule stated and worked through in §3.1
(`269135729`, which does). The rule is implemented as §3.1 defines it.

**Postbarzahlung is not built here.** A CPPP payment goes to BAWAG PSK's
collection account with the real recipient in `UltmtCdtr` and a CashPerPost
reference in `EndToEndId` — none of which a bill from a creditor can express.
Flagging one correctly and addressing it wrongly is worse than not offering it.
PS-12 knows the format and checks any file that carries the mark.

### Saying what a payment settles

`structured_remittance: true` on a payment run writes each `Ustrd` in the
**EACT** form instead of free text:

```
/CINV/SW-2026-004512/ 384.20/ 20260602
```

The European Association of Corporate Treasurers defines this so the 140
characters can carry invoice references, applied amounts and dates that survive
the whole European payment chain — and that the creditor's ledger can match
without a human reading them. The component separator is a slash **followed by
a space**, which is what lets a reference contain a slash of its own.

Two things worth knowing. An element is never cut in half to fit: a caller that
overflows 140 characters is told which elements did not make it, because a
payment naming four of its six invoices is worse than one naming none — the
supplier reconciles four and chases two that look unpaid. And EACT's `/URL/`
example is an email address, which **cannot travel in a SEPA `Ustrd` at all**:
the character set has no `@`, so it arrives with that character replaced.

A Finanzamtszahlung is never restructured — its `Ustrd` has its own grammar.

### What it does not do — and why

**This module holds no bank credentials and speaks no bank protocol.** It
writes a file. That boundary has not moved: an EBICS client means subscriber
keys, certificates and INI/HIA/HPB onboarding per bank and per customer, and a
key that can move money has no business sitting in a CRUD app beside the
invoice table.

What changed is where that work lives. **PS-12 Banking** is a Platform Service
that does hold those keys, in one guarded place, and MOD-04 reaches it over an
API like any other service:

- `BANKING_URL` **unset** — the default, and what most installations want — and
  this module behaves exactly as described above. Download, upload, mark
  executed. No outbound calls, no keys, nothing to certify.
- `BANKING_URL` **set** — a "Send via EBICS" button appears beside "Download
  XML" and hands the same bytes to PS-12, which signs them and talks to the
  bank. **The download never goes away**, because a bank connection is optional
  and the file is the fallback for the day the connection is down.

And in the other direction: PS-12 collects the bank's **payment status
reports** (`pain.002`) and folds them back, so a run settles itself. A report
saying the money moved (`ACSC`) marks the run executed and its bills paid; one
saying the bank refused it releases the bills back to `open` for a corrected
run; one refusing some of the transfers releases exactly those. Nobody has to come back and press "mark executed" — though the button
stays, because a bank that sends no status reports is still a bank.

The file stays the standardised part either way. Every bank takes it, nothing
here has to be certified against any bank's API, and an outage at the bank
cannot break bookkeeping.

The file is a valid pain.001.001.09, checked against the ISO 20022 schema
(`test/sepa-schema.test.ts`). German banks take no other version for SEPA
credit transfers from **11/2026** (BTF mapping table, `ebics.de`, 27 February
2026). Runs made before this module wrote .09 keep downloading as the .03 file
the bank already has; one that was never uploaded is discarded and made again.
The payer's postal address is written, town and country in fields of their
own, as soon as one of the two banks is outside the EEA (Switzerland, United
Kingdom …): there the scheme makes it mandatory (EPC131-17 v3.1; EPC132-08
2025, element 2.23). A run that needs it is refused while the company's town or
country is unknown. Within the EEA it is optional and left out. Banks still differ in
what they accept — some insist on a BIC, some cap the number of transfers,
some want a lead time on the execution date. **Run one file through your
bank's file check before the first live upload**, the same way MOD-06's ERP
export profiles are examples rather than certifications.

### The six rules the tests pin

1. **A bill is paid once.** A bill enters at most one *live* payment run.
   `server/bills.ts` checks it and answers 409; a partial unique index
   (`payment_run_items (bill_id) WHERE active = 1`) makes it impossible
   rather than merely checked. Everything else about payables is
   recoverable — paying a supplier twice is the one mistake that costs real
   money and takes weeks to get back.
2. **A produced file never changes.** A run freezes the debtor account and
   every transfer's creditor name, IBAN, BIC, amount and remittance at the
   moment it is created. Correcting a supplier's IBAN afterwards changes the
   *next* run, never the file the bank already holds — and downloading a run
   again yields byte-identical XML, because the identifiers and the creation
   timestamp are stored, not regenerated. (A bank rejects a second file with
   a `MsgId` it has seen; that is the protection, and it only works if the
   same run keeps the same id.)
3. **An unusable own account stops everything, early.** The debtor is
   `SELLER_IBAN` — the same account printed on your invoices. The shipped
   placeholder fails its check digits on purpose, so a fresh installation
   says so on the screen and refuses to build a run, instead of producing a
   file the bank bounces after everyone has stopped looking.
4. **Only characters the scheme allows reach the file.** "Müller & Söhne"
   becomes "Mueller + Soehne" deterministically (`shared/sepa.ts`), accents
   are dropped to their base letter, and anything else becomes a space —
   never a rejected file, and never a silently mangled payee.
5. **A run reaches the bank at most once, and the bytes are the bytes.**
   With PS-12 wired, a run already sent is refused locally before it reaches
   the service that would sign it, and cannot be discarded — releasing bills
   whose file may be in a bank's queue is rule 1 all over again. What is sent
   is `paymentRunXml`, the same function the download serves, so an operator
   falling back to uploading by hand uploads the identical file. Rule 1 still
   holds across the boundary: PS-12 deduplicates on the run's own `MsgId`, so
   even a lost idempotency key cannot pay twice. And what the bank later says
   about it wins: a run accepted at upload and refused by a `pain.002` two days
   later ends up `rejected`, with its bills released, not quietly "sent" — even
   when somebody had marked it executed in between.
   The run is marked as handed over **before** the call, so nothing can discard
   or resend it while the bank answers. When no answer comes back, that is not
   "not sent": the run stays with the bank as `unknown`, and a refresh asks
   PS-12 by `MsgId` whether it got the file. Only a person who checked with the
   bank can release such a run (`POST …/release`, `manage`). Pinned by
   `test/banking.test.ts` and `test/bank-submission.test.ts`.
6. **A repointed account is not paid on one person's word.** "We have new
   bank details" is the classic payment redirection, from outside or from
   inside. Only `manage` may change a creditor's IBAN or BIC, on a route of
   its own (`PUT /api/creditors/:id/bank-account`); the ordinary edit refuses
   a different account with 422. Every change to a creditor — each field,
   old and new value, the person — goes into `creditor_history` in the same
   transaction, append-only by trigger, and onto PS-07 as
   `creditor.bank_account_changed` (fields only, never the IBAN). Then, for
   `BANK_CHANGE_HOLD_DAYS` (14) days, a payment run with one of the
   creditor's bills is **refused** with 409 naming who changed it, until a
   second `manage` person confirms the new account — never the one who
   changed it. The hold is derived from the history, not stored. A creditor
   created with an account is not held: there was no account to redirect
   from. `test/creditor-history.test.ts` pins all of it. (A one-person
   installation waits out the fourteen days; that is the price of the rule.)

### Matched against the purchase order (MOD-06)

A bill may name the MOD-06 purchase order it is for (`po_number`) and its
**net** amount (`net_cents` — POs are priced net). With `PROCUREMENT_URL`
set, this module asks MOD-06 whether it may be paid, sending what has been
invoiced against the PO so far: this bill, the earlier ones, and any later
one that is already paid or in a payment run — never a cancelled one, and a
later *open* bill does not hold an earlier one. MOD-06 compares that with what was ordered and what has arrived
(its README has the rule and the tolerance) and this module keeps every
answer, append-only.

- It asks when a bill is entered or edited, on *Check again*, and once more
  for every selected bill when a payment run is created — the last word
  before money leaves. A run refuses a bill that is **held** (its latest
  answer is anything but `matched`) or **not checked** (MOD-06 never
  answered).
- An outage of MOD-06 is recorded and decides nothing: the last real answer
  stands, so it neither pays a held bill nor holds a matched one.
- **The order must be the creditor's.** MOD-06 says whose order it is; a bill
  of another creditor is held even when the amount fits. The modules compare
  names (case, umlauts, accents, punctuation and a left-out legal form make
  no difference; a different one does). Where a supplier is written
  differently in the two, one release settles it for that creditor and that
  supplier.
- A manager may **release** a held bill with a reason (`manage`); the
  release covers the verdict it answered. An edit asks again, and a new
  held verdict needs a new release.
- **Line by line**, when the bill has the supplier's lines (read from its
  document): they go to MOD-06 with the lines of the earlier bills on the
  PO, and MOD-06 matches each to a PO line by article number or
  description. A line it counts as an issue — more than arrived or was
  ordered, above the PO price, a sizeable line not on the PO — holds the
  bill even when the amount matched, because the same money can be the
  wrong goods. Each check keeps the line verdicts; this module counts the
  issues itself. A release covers the line issues of the verdict it
  answers, like the rest. A bill without lines is matched on its amount.
- Without `PROCUREMENT_URL` nothing is asked and nothing held; the PO
  number is then a reference like any other. *Mark paid* records a payment
  made elsewhere and is not held — it is a fact, not an instruction.

Pinned by `test/bill-match.test.ts` (the net amount, the cumulative
amount, that a later open bill never changes an earlier verdict while a paid
one counts, another creditor's bill, unknown POs,
the run refusing and then paying, asking again before paying, the outage,
standalone, the release and its scope; line by line: the lines sent so far
and only with lines, a line issue holding a matched amount, the issue
counted here, the release).

### Read from the document (PS-15)

With `READING_URL`, *Read from document* on the Bills screen takes the supplier's
invoice — an XRechnung, a ZUGFeRD PDF, an ebInterface file, a printed PDF,
or (with a model set in Settings) a scan — and fills the bill form from it.
PS-15 does the reading ([its README](../../platform/ps-15-document-reading/README.md)), and asks
PS-04 only when a model must read;
`server/bill-reading.ts` turns what it read into a proposal:

- **The creditor** by IBAN (the account the money goes to), else by exact
  name; neither → *Create creditor* with the name, IBAN and BIC from the
  document. A name match whose IBAN differs from the one on file is the
  classic invoice-fraud letter and says so first, before anything else.
- **The amount** is what is still to pay (EN 16931 BT-115), not the gross
  of a part-paid invoice; net, dates, the PO (BT-13) and the payment
  reference come along.
- **The lines come along** — description, the supplier's article number
  (BT-155), quantity, unit price, VAT rate, net — from an e-invoice exactly,
  from a model when one read the document; the labelled-pattern reader of a
  printed PDF reads no lines. Lines without a net amount (a text note in
  the invoice) are left out. In the form they can be dropped, not typed;
  the bill keeps them, an edit keeps them unless it sends new ones.
- **Twice is flagged.** The same file again (its SHA-256 is kept on the
  bill), or the same supplier number for that creditor, answers *Already
  entered as bill #n* — the unique key would refuse the save anyway, but
  a reprint with another file is caught before anyone types.
- **Our own identity goes along** (`SELLER_*` / Settings): our name, VAT ID
  and IBAN are on every invoice we receive, as the buyer's, and are never
  taken for the supplier's.
- **The original stays.** The file read is stored with the bill, byte for
  byte; a bill typed by hand takes its original in the form or later (*Add
  original*). The database refuses to change or delete it, a download is
  checked against its SHA-256, and a bill that has one can be cancelled but not
  deleted ([`server/bill-documents.ts`](./server/bill-documents.ts),
  `test/bill-documents.test.ts`).
- **Reading saves nothing.** The person checks, corrects and saves; the bill then
  records how it was read (`read_from`: `e-invoice:cii:pdf`, `text`,
  `model:anthropic` …) and from which document (`document_sha256`). Warnings
  from PS-15 (totals that do not add up, a failing IBAN check, a credit
  note) stand above the form.
- **Which model may read is the administrator's** (Settings → *Bills ·
  reading them from the document*, `manage`): none by default, so nothing
  leaves PS-15; a model reads scans and photos and means the invoice is
  sent to that provider. A **class** (`tier:small`, `tier:medium`) asks
  PS-04's approved models of that class, those on the company's own server
  (PS-14) first, where the invoice does not leave; they read text and text
  layers, lines included, not scans. The bill then says `model:local`.
  *(bill-reading: "may name a class…")*
- **Waiting is allowed on this route only.** A scan, or a model on the
  company's own server loading from disk, takes minutes; the route keeps the
  person's connection open for `READING_TIMEOUT_SECONDS` (+30 s), every
  other route closes an idle one after `REQUEST_TIMEOUT_MS`.
- Without `READING_URL` the button is not shown and the form is typed as before.

Pinned by `test/bill-reading.test.ts` (the proposal and our own identity
sent along, the lines proposed, saved, kept, replaced, removed and
validated, creditor by IBAN and the changed-IBAN warning, read-from kept
and both duplicate paths, a part-paid invoice, PS-15's refusals and outage,
the longer wait on this route only,
standalone, and the settings with their level).

### From a mailbox (PS-05)

With `INTEGRATION_URL` and `PLATFORM_SERVICE_TOKEN`, and switched on in Settings
(`manage`, off by default), the server reads the mailbox suppliers write to — through
PS-05, which holds its password ([its README](../../platform/ps-05-integration-hub/README.md)) —
and lists what came under *Incoming* on the Bills screen
([`server/bill-mailbox.ts`](./server/bill-mailbox.ts),
[`server/incoming-documents.ts`](./server/incoming-documents.ts)):

- **None becomes a bill by itself.** A person opens a document, sees it beside
  the bill form, checks and saves; the bill then carries the original and the
  mail it came by. Or they set it aside with a reason (and can put it back).
  Every decision names the person and the time.
- **It is read when somebody opens it**, not on arrival: reading may cost a
  model call, and half of what arrives is no invoice. Without `READING_URL`, or
  when reading fails, the form is empty and the document stands beside it.
- **The sender decides nothing.** Anybody can write any sender. It is shown,
  and goes neither to PS-15 nor into the proposal: the creditor comes from the document's IBAN,
  else its name, and another IBAN than the one on file is warned about as above.
- **What is taken**: PDF, XML and scans (PNG, JPEG) up to 10 MB, 20 files a
  mail. Pictures inside the text (logos), web pages and other files stay in
  the mailbox, and the list says which and why. A mail without a usable file is
  listed with the reason, so nobody searches for it. Automated mail counts:
  billing programs send it.
- **Each message once** — by its Message-ID, and stored before PS-05 marks it
  read, so a crash in between takes nothing twice. A second mail under the
  same Message-ID that brings another file is a mail of its own: some billing
  programs reuse one, and the second invoice must not vanish. A message that
  cannot be stored is recorded with the error and holds up no other.
- **The same document twice** (same SHA-256 as an earlier one, or as the
  original of a bill) is shown as *already received* and does not wait — unless
  the first was set aside before it came, or its bill was cancelled.
- **What became no bill is deleted** after 180 days (30 to 3650, Settings),
  counted from the last decision, else from the arrival; the list shows the
  day, the inbox warns two weeks before. Such a file is other people's mail — an
  application, a delivery note, somebody else's invoice — kept for no purpose
  any more (Art. 5 (1) (e) GDPR); half a year is time enough to ask for one again.
  The message itself stays in the mailbox: marked unread, it is taken
  again. **An invoice the company owes must therefore be entered**, not left or set
  aside: the bill keeps it, and a bill's original is never deleted here.
- **Give it a mailbox of its own.** Every unread message is taken and marked read;
  a mailbox MOD-12 or a person reads too would be split between them.

PS-05 away fails nothing: Settings and the Bills screen show the last error,
and the next poll asks again. Pinned by `test/bill-mailbox.test.ts`.

### An employee's expense claim (MOD-11)

With `TIME_TRACKING_URL` set, the bills screen lists the employees' expense
claims that MOD-11 approved to be paid **by transfer**. "Take over as bill"
fetches the claim (`shared/expense-transfer.ts`, byte-identical in MOD-11),
and:

1. **checks it** — the lines add up to the total, the account is a valid
   SEPA IBAN — before anything else happens;
2. **tells MOD-11 it is handed over**, before the bill exists: from then on
   MOD-11 refuses to mark the claim paid by hand, so it cannot be paid
   twice; when MOD-11 does not confirm, nothing is created;
3. **makes one bill** to the employee: the creditor found by the IBAN or
   created, the claim number as the reference ("Spesen SP-2026-0001 …" as
   the payment purpose), due today, one line per allowance and per VAT rate
   of each receipt. The bill names its claim (`expense_claim`, unique), so a
   second import returns the first bill.

From there it is an ordinary bill: it goes into a payment run and the
pain.001 file. It keeps the claim's amount, reference and payee, and it is
paid — not cancelled or deleted, which would leave the claim handed over and
never paid. When it is paid (the run executed, or "mark paid"), MOD-11
hears it, with the run's message id as the reference; a report that does
not get through is kept and sent again the next time the claims are opened. When
the bank sends such a transfer back, the bill is owed again and MOD-11 hears
that too, with the bank's reason: the claim there goes back to approved.

Pinned by `test/import-expense-claim.test.ts` (standalone, one bill per
claim and creditor by IBAN, the order of handover and bill, refusals before
anything is told, MOD-11's own refusals passed on, the locked amount and
payee, the paid report through a run and its retry, a transfer that comes back,
and the wire itself).

### Money, and what a bill is not

A bill's `amount_cents` is the **gross amount to transfer** — what the
supplier's invoice says is due. Bills carry no VAT split and no tax logic:
a bill is a payment instruction, not a tax document, and inventing a VAT
breakdown in the screen least qualified to choose a rate would be worse
than not having one. A bill may keep the supplier's **lines** (`bill_lines`)
— but only as a copy of the document, read from it (see *Read from the
document*): nothing is summed from them into what is paid or matched. Their
net sum (`lines_net_cents`) is derived and shown beside the bill's net; a
difference is not refused, because EN 16931 allows allowances and charges
on the whole invoice (BT-107/108). Your bookkeeping is where the split
belongs. Money stays integer cents until the two-decimal string the schema
demands, and the file's `CtrlSum` is summed from those same integers, so it
can never be a rounding of a rounding.

### Field by field

| pain.001 element | Comes from |
| ---------------- | ---------- |
| `GrpHdr/MsgId` | `MOD04-<date>-<8 hex>`, generated once and stored — the bank's duplicate check |
| `CreDtTm` | when the run was created (stored, so the file is reproducible) |
| `NbOfTxs` · `CtrlSum` | counted and summed from the run's own transfers |
| `ReqdExctnDt/Dt` | the execution date on the run; today by default, never in the past |
| `Dbtr` · `DbtrAcct` | `SELLER_NAME` / `SELLER_IBAN` (or the PS-11 `self` party) |
| `DbtrAgt` | `SELLER_BIC`, or `Othr/Id = NOTPROVIDED` when unset — SEPA is IBAN-only |
| `BtchBookg` | `false`: one statement line per payment, so each keeps its own trail |
| `ChrgBr` | `SLEV` — the only charge bearer a SEPA credit transfer allows |
| `EndToEndId` | `B<bill id>-<their reference>`, ≤ 35 chars — what comes back on the statement |
| `Cdtr` · `CdtrAcct` · `CdtrAgt` | the creditor, frozen into the run; `CdtrAgt` omitted without a BIC |
| `RmtInf/Ustrd` | the bill's payment reference (its `remittance`, else the supplier's invoice number) |
| `RmtInf/Strd` | used instead when that reference is a valid ISO 11649 `RF…` creditor reference, as `SCOR` |

### Trying it

```sh
export SELLER_IBAN="AT61 1904 3002 3457 3201"   # your own account
npm run seed && npm start
```

Sign in, open **Bills** (the seed ships four creditors and six bills), tick
the open ones, pick an execution date and press *Create payment file*. The
run opens with its transfers listed; **Download XML** is the file. Or from
the API:

```sh
curl -s -b cookie.txt -X POST localhost:3004/api/payment-runs \
  -H 'Content-Type: application/json' -d '{"bill_ids":[1,2]}'
curl -s -b cookie.txt localhost:3004/api/payment-runs/1/sepa.xml
```

Validate the result against the schema if you want to see it for yourself:

```sh
xmllint --noout --schema test/schema/pain.001.001.09.xsd sepa-mod04-….xml
```

With `BANKING_URL` pointed at a PS-12 with a live connection, the same run has
a **Send via EBICS** button beside the download, and:

```sh
curl -s -b cookie.txt -X POST localhost:3004/api/payment-runs/1/submit
```

answers with the run carrying `status: "submitted"`, the bank's order id and
its verdict.

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: held incoming invoices and payment runs prepared by someone else wait for `manage`; incoming invoices due within two days, overdue outgoing ones and supplier invoices from the mailbox nobody has entered wait for `edit`; held invoices, prepared runs and bills due tomorrow are told in the digest. Counted from the rows on every request,
told once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

Kept out deliberately to stay a 3–4 week module. If you need any of
these, that's commissioned work — exactly the kind 0815software does:

- **Sending email** — standalone, "send" means mark-as-sent and assigns the
  number (no SMTP). With PS-03 wired the customer is told by email that the
  invoice was issued; the file itself is not sent, PS-03 carries no
  attachments (see above).
- **A local user table, per-customer permissions** — standalone this is
  one staff admin; several people with their own levels come from PS-01
  (see [Users and access levels](#users-and-access-levels)).
- **Other currencies and VAT regimes** — EUR only; the Austrian (0/4.9/10/13/20 %)
  and German (0/7/19 %) rates (`shared/vat.ts`, the same file in MOD-07, 13
  and 17). 4.9 % is refused for a supply before 1 July 2026, and its revenue
  account has no suggestion — the export asks for it (`test/vat.test.ts`). A 0 % line names its VAT category (exempt,
  reverse charge, intra-EU supply, export, zero-rated, not subject); one
  category per invoice.
- **Subscriptions beyond fixed templates** — usage-based billing, proration,
  automatic sending. Recurring drafts are the Recurring screen, quotes are
  MOD-13 Offers, reminders are the Dunning screen.
- **Corrected invoices (type 384) and refunds** — a wrong invoice is
  cancelled and reissued; part of a correct one is a partial credit note.
  Paying a customer's credit back is a bank transfer outside this module.
- **Bank reconciliation without PS-12** — standalone, payments are recorded
  manually or via the API and a payment run is marked executed by a human.
  With PS-12 Banking wired, statements come back in and are matched (see
  [Incoming payments](#incoming-payments--the-other-direction-and-equally-optional)).
  MT940 and PSP settlement files are not read.
- **Invoices from supplier portals, and by link** — a mail that only says
  where to download the invoice is listed as one without a document; somebody
  downloads it and adds it with *Read from document*.
- **UBL and PEPPOL transport** — the e-invoices are downloaded; nothing is
  sent over PEPPOL, and the UBL syntax is not written. Incoming e-invoices are
  read into a bill only with PS-15 wired (see
  [Read from the document](#read-from-the-document-ps-15)); the received file
  is kept with the bill either way. See [`docs/E-RECHNUNG.md`](../../docs/E-RECHNUNG.md).
- **Bank transport other than EBICS** — standalone the module produces the
  file and stops there; PS-12 Banking sends it over EBICS. See
  [Bills and the SEPA payment file](#bills-and-the-sepa-payment-file).
- **Other payment message versions and schemes** — `pain.001.001.09`
  only. SEPA Direct Debit
  (`pain.008`, collecting from customers) needs mandates, which is a
  data model this module does not have.
- **Approval before payment** — whoever can sign in can produce a file.
  The bank's own authorisation is the second pair of eyes; multi-tier
  approval of a payment run is the MOD-06 pattern, not this module's.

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
| `billing_find_customers` | Customers by name, email or VAT id | `GET /api/customers` | `view` | read |
| `billing_find_invoices` | Invoices by number or customer, by status or overdue only | `GET /api/invoices` | `view` | read |
| `billing_get_invoice` | One invoice with lines, payments and credit notes | `GET /api/invoices/:id` | `view` | read |
| `billing_overdue` | Overdue invoices with days overdue, open amount and next reminder level | `GET /api/dunning` | `view` | read |
| `billing_customer_ledger` | One customer's account with running balance and totals | `GET /api/customers/:id/ledger` | `view` | read |

Not offered: finalizing, cancelling, credit notes, dunning notices, payments,
payment runs, e-invoice files and exports — they have legal or outside
effect, and a person does them here. Amounts come as cents plus display text.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:invoice-billing:view` | `view` | read everything, change nothing |
| `module:invoice-billing:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:invoice-billing:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. Beyond the method default, [`server/access.ts`](./server/access.ts) names: `PUT /api/creditors/:id/bank-account` → `manage`; `POST /api/creditors/:id/bank-account/confirm` → `manage`; `POST /api/payment-runs` → `manage`; `POST /api/payment-runs/:id/submit` → `manage`; `POST /api/payment-runs/:id/mark-executed` → `manage`; `POST /api/payment-runs/:id/discard` → `manage`; `PUT /api/settings/seller` → `manage`; `PUT /api/accounting-settings` → `manage`; `POST /api/bills/:id/release-match` → `manage`; `GET /api/bills/incoming`, `/incoming/:id/file` and `/incoming-mails` → `edit` (mail nobody has looked at may hold anything); everything under `/api/settings/bill-mailbox` → `manage`. A refused request answers **403**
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
