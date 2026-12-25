# MOD-06 · Procurement Tracker

RFQ, purchase orders, multi-tier approval workflows, goods receipts and
the three-way match. Export to any ERP CSV format. Part of the [0815software](https://0815software.com) module
catalogue — standard business software, AGPL-licensed, always free.

Three correctness properties are the point of this module, and the test
suite proves each of them:

1. **Approval tiers are derived from the total — and frozen at submit.**
   The threshold brackets live in ONE server config file
   ([`server/approval-config.ts`](server/approval-config.ts)). Submitting
   a PO computes its required tiers from its total and writes an
   immutable snapshot (total + tiers); approvals must then be recorded
   strictly in tier order (tier 2 before tier 1 → 422), and only a fully
   approved PO can be marked ordered (anything pending → 422).
2. **Approval history is append-only** (MOD-03's ledger philosophy).
   Approval rows are never updated or deleted (triggers refuse it). A rejection — or a manual
   return-to-draft — puts the PO back into `draft`, which makes the
   current submission's approvals *void by derivation*; every row stays
   in the timeline forever, labelled VOIDED. Re-submitting starts a
   fresh submission and every tier approves again.
3. **Frozen means frozen.** Any edit to a submitted or partially
   approved PO's lines is a 409 — the lines are exactly what the
   approvers saw. Send it back to draft first (voiding the approvals),
   then edit. RFQ lines freeze the same way once the first quote
   arrives, and awarding copies the winning quote 1:1 into a draft PO
   inside one transaction.
4. **What arrived is derived and append-only — and decides what may be
   paid.** Goods receipts are recorded against an ordered PO; how much of a
   line has arrived is their sum, never more than was ordered, never below
   nothing, and a miscount is corrected by a correction receipt with a
   reason. The three-way match (`POST /api/match`) answers MOD-04 from what
   was ordered and what arrived. See [Receiving and the three-way
   match](#receiving-and-the-three-way-match).

## Stack

Deliberately standard and boring (same as MOD-01 … MOD-05):

| Layer    | Choice                                      |
| -------- | ------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)       |
| API      | Node + Express 5                            |
| Storage  | better-sqlite3 (single file, zero services) |
| Styling  | Hand-rolled CSS, no framework               |
| Tests    | Vitest + Supertest                          |

Runtime dependencies: `express`, `better-sqlite3`, `react`,
`react-dom`. That's all — no CDN, no external services.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-06-procurement-tracker
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3006
npm run dev:api

# terminal 2 — UI on :5196 (proxies /api to :3006)
npm run dev:web
```

Open http://localhost:5196 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3006
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

Thirteen tables, no stored derived state:

```
suppliers        name, contact, email, notes                  (CRUD via UI/API)
rfqs             title, status (open|awarded|closed), due date,
                 award audit trail (winner, PO, timestamp)
rfq_lines        rfq, position, description, quantity, unit   (no prices!)
rfq_invitations  rfq × supplier (unique)
quotes           rfq × supplier (unique), valid_until, note
quote_lines      quote × rfq_line → unit_price_cents
purchase_orders  number, supplier, optional source rfq,
                 status (draft|submitted|ordered|closed), submission_no
po_lines         po, position, description, quantity, unit,
                 unit_price_cents
po_submissions   APPEND-ONLY: po × submission_no → frozen total_cents
                 + required_tiers, one row per submit
approvals        APPEND-ONLY: po, submission_no, tier, decision
                 (approved|rejected), approver, note, timestamp
po_counters      year → last_seq                              (PO number source)
po_lines.sku     the MOD-03 article number of a stock line    (null for services)
goods_receipts   APPEND-ONLY: po, number (PO-…/WE-n), kind (receipt|correction),
                 received_on, note, actor; MOD-03 booking outcome
goods_receipt_lines  receipt × po_line → quantity              (received is their sum)
procurement_settings tolerance %, tolerance cap, receiving warehouse (one row)
```

**Money** is integer cents everywhere (MOD-04's discipline); euros exist
only at the rendering edge. Prices are **net** — procurement has no VAT
handling (out of scope, see below). A PO's total is derived as
`sum(round(quantity × unit_price_cents))` per line by one shared
function (`shared/money.ts`) used by the server, the client preview and
the tests, so they can never disagree. The only persisted total is the
frozen `po_submissions` snapshot — the number the approval tiers were
derived from.

**Derived statuses** never hit a column:

- RFQ `quoted` = stored `open` + at least one quote received.
- PO `approved` = stored `submitted` + every frozen required tier has an
  active approval.
- An approval row is `voided` when its submission is no longer the
  active one (superseded by re-submit, or the PO went back to draft).

**A supplier's contact.** The contact person, the email address and the notes
are personal data. *Erase contact* on a supplier that has RFQs or orders
(`manage`; `server/erase.ts`, pinned by `test/erase.test.ts`) first shows what
would go, then takes it; a supplier nobody refers to is simply deleted.

- Contact, email and notes go at once, also while an order runs: they are on no
  voucher. The supplier's name stays, as the other side of its orders.
- Free text on a purchase order, its receipts, its approvals and the quote it
  came from can name the person, too. It stays while the order is not closed and
  for ten years from the end of the year it was closed in — the module does not
  know the company's country and takes the longest period
  (`server/retention.ts`). The answer lists each with its date; erase again
  after it.
- A quote that won nothing loses its note once the RFQ is decided.

## Lifecycles

```
RFQ:  open ──first quote──▶ quoted (derived) ──award──▶ awarded ──▶ (draft PO)
        │                                     └────────close───▶ closed (no award)
PO:   draft ──submit──▶ submitted ──all tiers──▶ approved (derived)
        ▲                  │                        │
        │            reject at any tier        mark ordered
        └──────────────────┘                        ▼
        └────return-to-draft────┘             ordered ──close──▶ closed
```

- RFQ lines are editable while open and unquoted; the first quote
  freezes them (409). Awarding requires a recorded quote (422 without
  one) and is terminal — a second award is a 409. Close-without-award is
  the other terminal state.
- A quote must price **every** RFQ line (422 otherwise) and only invited
  suppliers can quote (422). Quotes can be replaced while the RFQ is
  open.
- PO numbers (`PO-2026-0001`, per-year sequence) are assigned at
  creation and survive every submit/reject cycle.
- Deleting is only possible where nothing is lost: open RFQs without
  quotes, and draft POs that were never submitted (and weren't created
  by an award). Everything else is a 409 — history is append-only.

## Approval rules — one config file

[`server/approval-config.ts`](server/approval-config.ts) is the single
source of truth. The defaults:

| PO total (net)         | Required tiers                              |
| ---------------------- | ------------------------------------------- |
| ≤ €1,000.00            | 1 (Team lead)                               |
| ≤ €10,000.00           | 1 + 2 (Department head)                     |
| above                  | 1 + 2 + 3 (Finance)                         |

Bounds are **inclusive**: a PO of exactly €1,000.00 needs tier 1 only;
€1,000.01 needs tiers 1+2. The tests pin these boundaries.

Change the workflow by editing that file (labels, thresholds, more
tiers, more brackets); a self-check at startup rejects malformed
configs. The UI renders the rules fetched from `GET /api/config` — it
never duplicates the thresholds. Because each submission freezes its
own tier list, config changes never affect POs already in approval.

**The approver is the signed-in person.** Deciding a tier needs `manage`
on this module (PS-01 `module:procurement-tracker:manage`, see
[`server/access.ts`](server/access.ts)); the approval row, the PS-07
audit event (`po.approved` / `po.rejected`) and the submitter's
notification all carry `actorOf` — the session's identity. An `approver`
field in the request body is ignored. Four eyes on top: the person who
submitted a PO cannot approve it, and one person cannot approve two
tiers of the same submission — both 409. Rejecting is not restricted,
since it only ever sends the PO back to draft. The standalone local
admin is exempt from the four-eyes rule: it is one shared login, so the
rule would only compare the account with itself and leave every PO
above tier 1 unapprovable.

## ERP CSV export — "any format" kept honest

Export mappings are declarative profiles in ONE config file,
[`server/export-profiles.ts`](server/export-profiles.ts): a profile is
a name, a delimiter and a column list — each column a header label, a
field path from the documented set, and an optional money/date format.
The render engine (`server/csv.ts`) never changes.

The export covers POs with status **ordered** (fully approved and sent
to the supplier, not yet closed), one CSV row per PO line, RFC-4180
quoting, CRLF line endings. Close a PO after importing it into your ERP
to drop it from the next export.

Field paths: `po.number`, `po.supplier_name`, `po.supplier_email`,
`po.supplier_contact`, `po.currency` (always `EUR`), `po.note`,
`po.total_cents`, `po.created_at`, `po.ordered_at`, `line.position`,
`line.description`, `line.quantity`, `line.unit`,
`line.unit_price_cents`, `line.net_cents`.
Money formats: `cents` (123456), `decimal-dot` (1234.56),
`decimal-comma` (1234,56). Date formats: `iso` (2026-07-18), `dmy-dot`
(18.07.2026), `ymd-compact` (20260718).

Three **example** profiles ship out of the box — conventions modelled on
the respective ecosystems, *not certified import formats*:

| Profile        | Flavour                                                        |
| -------------- | -------------------------------------------------------------- |
| `GENERIC`      | snake_case headers, ISO dates, dot-decimal euros, `,`          |
| `SAP-B1-STYLE` | DocNum/CardName/… headers, compact `YYYYMMDD` dates, `,`       |
| `DATEV-STYLE`  | German headers, `DD.MM.YYYY` dates, comma decimals, `;`        |

**Adding your ERP's format** is one config entry — no code:

```ts
// server/export-profiles.ts — append to EXPORT_PROFILES:
{
  name: 'MY-ERP',
  description: 'Our Navision import layout.',
  delimiter: ';',
  columns: [
    { header: 'OrderNo',  field: 'po.number' },
    { header: 'Vendor',   field: 'po.supplier_name' },
    { header: 'Date',     field: 'po.ordered_at', date: 'dmy-dot' },
    { header: 'Item',     field: 'line.description' },
    { header: 'Qty',      field: 'line.quantity' },
    { header: 'Amount',   field: 'line.net_cents', money: 'decimal-comma' },
  ],
},
```

Restart, and `MY-ERP` appears in `GET /api/config`, on the export page
and at `GET /api/export/pos.csv?profile=MY-ERP`. The startup self-check
rejects unknown field paths or format/field mismatches.

## Features

- **Suppliers** — CRUD with validation; deletion refused (409) once a
  supplier is referenced by RFQs or POs.
- **RFQ list/detail** — invite suppliers, enter/replace quotes, quotes
  side-by-side per line with derived totals and the cheapest column
  highlighted, one-click award (→ draft PO), close without award.
- **PO list** — search, status filter (including derived `approved`),
  tier-dot approval progress per row.
- **PO detail** — line items, frozen-tier summary, approve/reject with
  a note at the pending tier (signed as whoever is signed in), submit / return-to-draft /
  mark-ordered / close according to state, and the full append-only
  timeline: every submission snapshot and every decision, voided rows
  labelled.
- **PO editor** — drafts only; live total and the approval bracket it
  falls into, rendered from the server config.
- **Receiving** — on an ordered PO: what arrived per line, received of
  ordered, corrections with a reason, the receipts with their MOD-03 stock
  booking (and *Book again* when it failed); article numbers per line.
- **Matching** — the tolerance and the receiving warehouse (`manage`).
- **Export page** — profile cards (columns, delimiter, description) with
  CSV download, count and volume of ordered POs.
- **Auth** — a local admin login from env vars, or sign-in through PS-01
  with per-person access levels; signed session
  cookie naming a row in this database, so signing out ends it (`mod06_session`, HttpOnly, SameSite=Lax,
  optional Secure).
- **Languages** — the screens are in English and German, as each reader
  chooses ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). The module writes no
  documents or mails of its own; its notifications follow `DEFAULT_LANGUAGE`.
  CSV headers, stored states and the approval history stay as they are.

## Configuration

All runtime settings via environment variables (see
[`.env.example`](.env.example)):

| Variable            | Default                | Purpose                             |
| ------------------- | ---------------------- | ----------------------------------- |
| `PORT`              | `3006`                 | API / production server port        |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)     |
| `ADMIN_USERNAME`    | `admin`                | Login user                          |
| `ADMIN_PASSWORD`    | `admin`                | Login password — **change in prod** |
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for the session cookie     |
| `SESSION_TTL_HOURS` | `12`                   | Session lifetime                    |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS             |
| `INVENTORY_URL`     | —                      | MOD-03, to book received stock lines (warehouse chosen under Matching) |
| `BUSINESS_TIMEZONE` | `Europe/Berlin`        | Zone "today" is read in (received-on default, PO number year); an unknown zone stops the start |

Approval tiers and export profiles are deliberately *code* config
(`server/approval-config.ts`, `server/export-profiles.ts`), not env
vars — they are structured data with startup validation. The server
prints a warning while the default password is in use. The dev server
does not load `.env` files by itself — export the variables in your
shell or use `node --env-file`.

## API

All routes under `/api`, JSON in/out, session cookie required except
for `POST /api/login` and `GET /api/health`. Money in/out is integer
cents.

```
POST   /api/login                        {username, password} → session cookie
GET    /api/auth-mode                    local or SSO — which credentials to name
POST   /api/logout
GET    /api/me
GET    /api/config                       tier labels, threshold rules, export profiles

GET    /api/suppliers                    ?search= → suppliers + rfq/po counts
POST   /api/suppliers                    {name, contact?, email?, notes?}
GET    /api/suppliers/:id
PUT    /api/suppliers/:id
DELETE /api/suppliers/:id                409 if referenced by RFQs/POs
GET    /api/suppliers/:id/erasure        manage: what erasing the contact would take, and what stays
POST   /api/suppliers/:id/erase-contact  manage: do it → {fields, erased, kept, not_reached}

GET    /api/rfqs                         ?search=&status=&limit=&offset= (open|quoted|awarded|closed)
                                          → {rfqs, total, limit, offset}
POST   /api/rfqs                         {title, due_date?, note?,
                                          lines: [{description, quantity, unit?}]}
GET    /api/rfqs/:id                     lines, invitations, quotes w/ derived totals
PUT    /api/rfqs/:id                     open + unquoted only — else 409
DELETE /api/rfqs/:id                     open + unquoted only — else 409
POST   /api/rfqs/:id/invitations         {supplier_id} — duplicate → 409
PUT    /api/rfqs/:id/quotes/:supplierId  {valid_until?, note?, prices: [{rfq_line_id,
                                          unit_price_cents}]} — must cover every
                                          line (422); uninvited supplier → 422
POST   /api/rfqs/:id/award               {supplier_id} → {rfq, po (draft, copied)}
                                          no quote → 422; already awarded → 409
POST   /api/rfqs/:id/close               close without award — terminal

GET    /api/pos                          ?search=&status=&limit=&offset= (draft|submitted|
                                          approved|ordered|closed — approved is derived)
                                          → {pos, total, limit, offset}
POST   /api/pos                          {supplier_id, note?, lines: [{description,
                                          quantity, unit?, unit_price_cents}]}
GET    /api/pos/:id                      lines, frozen tiers, submissions, timeline
PUT    /api/pos/:id                      drafts only — submitted/approved/ordered → 409
DELETE /api/pos/:id                      never-submitted, non-award drafts only → 409
POST   /api/pos/:id/submit               freezes total + required tiers (config)
POST   /api/pos/:id/return-to-draft      voids approvals (history kept)
POST   /api/pos/:id/approvals            {tier, approver, note?} — out of order → 422,
                                          tier not required → 422, duplicate → 409
POST   /api/pos/:id/reject               {tier, approver, note?} → back to draft,
                                          approvals voided, history kept
POST   /api/pos/:id/mark-ordered         fully approved only — pending tiers → 422
POST   /api/pos/:id/close                ordered only
POST   /api/pos/:id/receipts             {kind?: receipt|correction, received_on?, note?,
                                          lines: [{po_line_id, quantity}]} — ordered POs only;
                                          beyond ordered or below zero → 422; a correction says why
POST   /api/receipts/:id/book-stock      book (again) in MOD-03 — 501 without INVENTORY_URL
PUT    /api/pos/:id/lines/:lineId/sku    {sku} — until the PO is closed
GET    /api/settings/matching            tolerance, receiving warehouse, MOD-03's warehouses
PUT    /api/settings/matching            {tolerance_percent, tolerance_cap_cents,
                                          receiving_warehouse, line_matching}  (manage)
POST   /api/match                        machine token: {po_number, invoiced_net_cents, lines?} →
                                          matched | awaiting_receipt | over_invoiced | not_ordered,
                                          plus lines[] and line_issues when lines were sent
                                          lines: [{item_id, description, quantity, net_cents}]

GET    /api/export/profiles              the shipped profiles
GET    /api/export/summary               {count, total_cents} of every ordered PO
GET    /api/export/pos.csv?profile=NAME  ordered POs through a profile (CSV download)
```

RFQs and POs are paged: `limit` defaults to 50, at most 200, `offset` from 0;
`total` counts every row the search and status match. Out-of-range or
non-integer values are a 422, never clamped. The derived statuses ("quoted",
"approved") are computed in SQL so the filter runs before the page is cut
(`test/paging.test.ts` holds them to the detail's). Suppliers stay whole —
master data, and the RFQ and PO forms pick from the full list.

Validation failures return `422` with `{error, details: [{field,
message}]}`; state conflicts (editing frozen POs, double award,
duplicate approval, deleting history) return `409`.

## Scripts

| Script            | What it does                                           |
| ----------------- | ------------------------------------------------------ |
| `npm run dev:api` | API with reload (tsx watch)                            |
| `npm run dev:web` | Vite dev server with `/api` proxy                      |
| `npm run seed`    | Create/seed the SQLite database (skips non-empty DBs)  |
| `npm run build`   | Type-check (client + server) and build both to `dist/` |
| `npm start`       | Run the production server (serves API + built client)  |
| `npm test`        | Invariant + API tests (Vitest, in-memory SQLite)       |

The tests prove the properties that matter: required tiers at every
threshold boundary (including exactly-at), out-of-order approval 422,
rejection returning to draft with voided-but-retained history, frozen
submitted POs (409), ordered blocked until fully approved (422), award
copying the winning quote 1:1 into a draft PO, double-award 409,
uninvited/incomplete quotes 422, exact headers and money/date
formatting for all three export profiles, and 401 everywhere without a
session.

## Deploy notes

This is an *internal* tool — put it behind your VPN or reverse proxy.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for
  `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`), `COOKIE_SECURE=true`, and terminate TLS in
  front (Caddy/nginx).
- Not a fit for serverless platforms: SQLite wants a persistent
  filesystem.

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: submitted POs wait for the approvers (`manage`, never the submitter) and are told at once from the amount the administrator sets in the matching settings, else in the digest; the final approval or a rejection reaches the submitter now; goods received, in the digest. Counted from the rows on every request,
told once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

Kept out deliberately to stay a 4–6 week module. If you need any of
these, that's commissioned work — exactly the kind 0815software does:

- **Per-tier permissions** — signing off a tier needs `manage` (see
  [Users and access levels](#users-and-access-levels)), but which manager
  may sign which tier is not enforced: any `manage` holder may decide any
  tier, within the four-eyes rule above.
- **Emailing RFQs or POs to suppliers** — inviting records intent,
  quotes are entered by your staff. No SMTP, no supplier portal; this
  module has zero external services.
- **VAT and other currencies** — net EUR prices only. Procurement
  compares and approves net; tax lives in your ERP.
- **Line-level invoice matching** — the match compares the net amounts
  invoiced, received and ordered for the whole PO, not line by line or
  price by price: MOD-04's bills carry no lines. Quality inspection,
  returns to the supplier and their credit notes are not modelled; a
  correction receipt takes goods back out of the count.
- **Budgets, cost centers, projects** — the note field is free text; no
  ledger dimensions.
- **Delegation, vacation rules, parallel approvals** — tiers approve
  strictly in sequence; anything fancier (either/or approvers,
  amount-scoped delegates) is an extension of the same frozen-snapshot
  model.
- **Certified ERP integrations** — the shipped profiles are examples in
  the spirit of their namesakes, not validated import formats. Live
  API/IDoc/OData integrations are commissioned work.

## MCP tools

AI assistants (Claude, ChatGPT, Copilot Studio) reach this module at
`POST /mcp` once someone with `manage` switches it on in the **AI apps**
screen — off by default; `MCP_ALLOWED=false` forbids it. People connect
with a personal key the admin allows them to create (shown once, stored as
a MAC, at most `edit`, revocable), or through the stack's one address in
MOD-18. Each tool calls an existing route with the person's own session, so
it can never do more than they can in the screen. Protocol and rules:
[`server/mcp.ts`](server/mcp.ts),
[`docs/MCP-CONTRACT.md`](../../docs/MCP-CONTRACT.md); tools:
[`server/mcp-tools.ts`](server/mcp-tools.ts).

| Tool | What it does | Route | Level | Kind |
| --- | --- | --- | --- | --- |
| `purchasing_find` | Purchase orders by number or supplier, by status; approval tiers still open | `GET /api/pos` | `view` | read |
| `purchasing_get` | One order with lines, current approvals and goods received | `GET /api/pos/:id` | `view` | read |

Not offered: drafting, submitting, approving, ordering, receiving — each
has money or a supplier behind it and stays in the screen.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

## Platform integration (optional)

When `AUDIT_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, this module records key
state changes on [PS-07 Audit Log](../../platform/ps-07-audit-log) via the
shared [`@0815software/platform-clients`](../../platform/clients) package
(it can also send via PS-03 when `NOTIFICATION_URL` is set). Best-effort and
opt-in — unset, the module runs standalone. See `server/platform.ts`.

With `CUSTOMERS_URL` set, a supplier created here is registered with
[PS-11 Customers](../../platform/ps-11-customers) as a **`supplier`** party, and
the master `party_id` is stored on the local row. Suppliers and customers never
match each other there, so a company you both buy from and sell to stays two
relationships with two sets of terms — a procurement import can never rewrite a
customer's billing address. Unset, the local `suppliers` table is the only record.
This module only ever sends to PS-11 and reads no contact back, so an erased
contact does not return from there, and one erased while links are being made
good is not sent (`server/supplier-link.ts`). Whether PS-11 still holds a
contact is asked and said in the answer; it is cleared there, since other
modules use the same party.

## Receiving and the three-way match

**Receiving.** Goods are received against an *ordered* PO, line by line,
as goods receipts numbered `PO-2026-0003/WE-1`, `/WE-2`, … — append-only,
with the person and the date. What has arrived on a line is the sum of its
receipt lines; a receipt never takes a line beyond what was ordered, and a
miscount is corrected by a **correction** receipt (negative quantities, a
reason required) that takes it back out — the first receipt stays.

**Stock in MOD-03.** A line with an article number (`sku`) is stock. With
`INVENTORY_URL` and a receiving warehouse set (*Matching*), each receipt's
stock lines are booked into MOD-03 (`POST /api/goods-receipts`, idempotent
on the receipt number). MOD-03's answer is recorded on the receipt: booked,
or failed with its reason and booked again later — the goods arrived either
way. Corrections are not booked; that stock is MOD-03's to adjust.

**The match.** MOD-04 asks before it pays a bill naming a PO, sending the net
amount invoiced against the PO so far. The answer:

| result | when |
| --- | --- |
| `matched` | invoiced ≤ received value + tolerance |
| `awaiting_receipt` | more than has arrived, not more than was ordered (+ tolerance) |
| `over_invoiced` | more than was ordered (+ tolerance) |
| `not_ordered` | the PO was never ordered |

The received value is what arrived at the PO's prices; the tolerance is
`min(value × percent, cap)` from *Matching* (default 2 %, at most 50 €).
Nothing about invoices is stored here — MOD-04 keeps them and every answer.

**Line by line.** The amount can match while the goods do not: ten widgets
invoiced, ten bolts received, the same money. When MOD-04 sends the
invoice's lines (everything invoiced against the PO so far), each is
matched to a PO line — by SKU against the supplier's article number, else
by its exact description (a description two PO lines share matches
neither) — and lines that land on the same PO line are summed:

| line result | when | holds the invoice |
| --- | --- | --- |
| `ok` | invoiced ≤ received, at ≤ PO price + tolerance % | no |
| `awaiting_receipt` | more invoiced than arrived, not more than ordered | yes |
| `over_ordered` | more invoiced than ordered | yes |
| `price_above` | unit price above the PO price + tolerance % | yes |
| `not_on_po` | no PO line has this SKU or description (freight …) | only above the tolerance cap |
| `unchecked` | matched, but the invoice gives no quantity | no |

The header result is unchanged; `line_issues` counts the lines that hold
the invoice on their own, and the message names them. *Match line by line*
in *Matching* (on by default, `manage`) turns it off: then only the amount
counts, whatever the lines say.

Pinned by `test/receiving.test.ts`: receipts and the derived figures,
never beyond ordered, only on ordered POs, corrections, the MOD-03 booking
(booked once, failure recorded and retried, nothing for services,
corrections or without a warehouse), the article number on a frozen PO,
every match result at its boundaries, the cap, and the machine token; line
by line: the right amount for the wrong goods, more than ordered, the unit
price at the tolerance boundary, lines summed per PO line (SKU in any case),
a line not on the PO below and above the cap, no quantity, the switch, and
malformed lines.

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:procurement-tracker:view` | `view` | read everything, change nothing |
| `module:procurement-tracker:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:procurement-tracker:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. Beyond the method default, [`server/access.ts`](./server/access.ts) names: `POST /api/pos/:id/approvals` → `manage`; `POST /api/pos/:id/reject` → `manage`; `PUT /api/settings/matching` → `manage`. A refused request answers **403**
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
