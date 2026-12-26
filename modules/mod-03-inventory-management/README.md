# MOD-03 · Inventory Management

Stock levels, SKUs, warehouse locations, and purchase order tracking in
one place. Part of the [0815software](https://0815software.com) module
catalogue — standard business software, AGPL-licensed, always free.

The core correctness property: **stock levels are never stored, they are
derived**. Every change to inventory — goods in, transfers, stocktake
corrections, PO receipts — is an entry in an append-only movements
ledger, and the current level of any product in any warehouse is simply
the sum of its movements. There is no mutable stock counter that can
drift out of sync, and the test suite proves it.

## Stack

Deliberately standard and boring (same as MOD-01 and MOD-02):

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | Hand-rolled CSS, no framework                 |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`, `react-dom`.
That's all.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-03-inventory-management
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3003
npm run dev:api

# terminal 2 — UI on :5193 (proxies /api to :3003)
npm run dev:web
```

Open http://localhost:5193 and sign in with the local-dev default
credentials **admin / admin**.

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3003
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

Eight tables, one invariant:

```
warehouses            code, name                       (added under Warehouses & suppliers)
products              sku, name, unit, reorder_point, barcode (GTIN, optional, unique)
suppliers             name, email                      (added under Warehouses & suppliers)
movements             product, warehouse, type, signed qty, reference, note, timestamp
purchase_orders       po_number, supplier, status, created_at, closed_at, closed_by, close_reason
purchase_order_lines  po, product, qty_ordered, qty_received
goods_issues          source, reference, order_reference, warehouse, actor  UNIQUE (source, reference)
reservations          source, order reference, product, warehouse, quantity needed,
                      actor, released_at                 UNIQUE (source, reference, product)
```

**The ledger.** `movements` is append-only, and the database refuses the rest:
an UPDATE or DELETE fails by trigger (`server/append-only.ts`,
`test/append-only.test.ts`). Quantities are signed and
each entry has one of six types:

| Type           | Sign | Meaning                                          |
| -------------- | ---- | ------------------------------------------------ |
| `receipt`      | +    | Goods in outside a PO (returns, found stock)     |
| `transfer_out` | −    | One leg of an inter-warehouse transfer           |
| `transfer_in`  | +    | The other leg — written in the same transaction  |
| `adjustment`   | ±    | Stocktake correction — **note required**         |
| `po_receipt`   | +    | Goods received against a purchase order line     |
| `goods_issue`  | −    | Goods out for another module's delivery note     |

Current stock per (product, warehouse) = `SUM(quantity)` over that pair's
movements. Transfers conserve total stock by construction (two legs that
sum to zero, one SQLite transaction, rejected with 422 if the source
warehouse doesn't hold enough). Adjustments that would push a level below
zero are rejected. The only mutable quantity anywhere is
`purchase_order_lines.qty_received` — PO *progress*, not stock — and it
is only ever updated in the same transaction that appends the matching
`po_receipt` movements.

**A supplier's contact.** The email address of a supplier is often a person's.
*Erase contact* on the supplier (`manage`; `server/erase.ts`, pinned by
`test/erase.test.ts`) shows what would go and then takes it: the address at
once, since no voucher carries it, and the reason a purchase order was closed
for once that order is ten years old, counted from the end of the year — this
module does not know the company's country and takes the longest period
(`server/retention.ts`). The supplier and its orders stay. The audit trail gets
the supplier's id, never the address.

**Purchase orders** flow `draft → ordered → partially_received →
received`. Receiving takes a target warehouse and per-line quantities;
partial receipts are fine, over-receipt (beyond `qty_ordered`) rejects
the whole request with 422, and the status is recomputed from the lines
after every receipt. Quantities have at most three decimals (422) and are
added up rounded to them, so 0.7 + 0.1 kg completes an order over 0.8. Drafts
can be deleted; ordered POs are history and cannot. When the rest will not
come, an ordered PO is **closed** with a reason and the person: it stops
counting as awaiting delivery and takes no more goods, and its lines keep what
was ordered and what arrived (`test/purchase-orders.test.ts`).

## Features

- **Stock overview** — one row per product, one column per warehouse,
  totals, search on SKU/name, low-stock filter (total ≤ reorder point,
  highlighted), CSV export of exactly the filtered view.
- **Products** — CRUD with validation (SKU format + uniqueness); delete
  is refused (409) once a product has ledger history. Per-product
  movement history with type, warehouse, signed quantity, reference and
  note.
- **Movements** — record receipts and adjustments from the UI; transfer
  stock between warehouses with an auto-generated `TRF-…` reference
  linking both legs.
- **Purchase orders** — create drafts (supplier + lines), mark ordered,
  receive fully or partially into any warehouse, with live status
  tracking.
- **Auth** — a local staff login from env vars, everybody's own with PS-01; signed session
  cookie naming a row in this database, so signing out ends it (HttpOnly, SameSite=Lax,
  optional Secure).

## Configuration

All via environment variables (see [`.env.example`](.env.example)):

| Variable            | Default                | Purpose                                  |
| ------------------- | ---------------------- | ---------------------------------------- |
| `PORT`              | `3003`                 | API / production server port             |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)          |
| `ADMIN_USERNAME`    | `admin`                | Login user                               |
| `ADMIN_PASSWORD`    | `admin`                | Login password — **change in prod**      |
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for the session cookie          |
| `SESSION_TTL_HOURS` | `12`                   | Session lifetime                         |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS                  |
| `MCP_ALLOWED`       | `true`                 | `false` forbids switching the MCP server on ([MCP tools](#mcp-tools)) |

The server prints a warning on startup while the default password is in
use. The dev server does not load `.env` files by itself — export the
variables in your shell or use `node --env-file`.

## API

All routes under `/api`, JSON in/out, session cookie required except for
`POST /api/login` and `GET /api/health`.

```
POST   /api/login                        {username, password} → session cookie
GET    /api/auth-mode                    local or SSO — which credentials to name
POST   /api/logout
GET    /api/me
GET    /api/warehouses
GET    /api/suppliers
GET    /api/suppliers/:id/erasure        manage: what erasing the contact would take, and what stays
POST   /api/suppliers/:id/erase-contact  manage: do it → {fields, erased, kept, not_reached}

GET    /api/stock                        ?search=&low=1&limit=&offset= → {rows, total, limit,
                                         offset}: levels per warehouse + total, by SKU
GET    /api/stock/export.csv             same filters, every row (not paged), RFC-4180 CSV

GET    /api/products                     the whole catalogue, for the pickers (not paged)
POST   /api/products                     {sku, name, unit, reorder_point}
GET    /api/products/lookup?code=        a scanned GTIN or SKU → the product (404 if none)
GET    /api/products/:id                 product + per-warehouse levels
PUT    /api/products/:id
DELETE /api/products/:id                 409 if the product has ledger history
GET    /api/products/:id/movements       ?limit=&offset= → {movements, total, limit, offset},
                                         newest first

POST   /api/movements                    {type: receipt|adjustment, product_id,
                                          warehouse_id, quantity, reference?, note?}
                                         (adjustment: note required, may be negative)
POST   /api/transfers                    {product_id, from_warehouse_id,
                                          to_warehouse_id, quantity, reference?, note?}

GET    /api/purchase-orders              ?limit=&offset= → {purchase_orders, total, limit,
                                         offset}, newest first
POST   /api/purchase-orders              {supplier_id, lines: [{product_id, quantity}]}
GET    /api/purchase-orders/:id
POST   /api/purchase-orders/:id/order    draft → ordered
POST   /api/purchase-orders/:id/receive  {warehouse_id, lines: [{line_id, quantity}]}
POST   /api/purchase-orders/:id/close    {reason}  ordered or partially received → closed
DELETE /api/purchase-orders/:id          drafts only (otherwise 409)

POST   /api/goods-issues                 machine token — {source, reference, warehouse_code,
                                         actor, lines: [{sku, quantity}]}; 201, or 200 on replay
POST   /api/goods-issues/cancel          machine token — {source, reference, actor}: its delivery
                                        note was cancelled, the goods go back (once)
GET    /api/goods-issues/warehouses      machine token — codes to issue from (and receive into)
POST   /api/goods-receipts               machine token — {source, reference, warehouse_code,
                                         actor, lines: [{sku, quantity}]}; idempotent
PUT    /api/reservations                 machine token — {source, reference, warehouse_code, actor,
                                         lines}: what an order needs; answers {reservations, short}
POST   /api/reservations/release         machine token — {source, reference, actor}; idempotent
GET    /api/reservations                 ?limit=&offset= → {reservations, total, limit, offset}:
                                         what is promised to orders and still reserved, oldest first
```

The growing lists page with `?limit=&offset=`: 50 rows by default, at most
200 (`422` beyond, or for a negative or fractional value). `total` counts
every row matching the filters, which run in SQL before the page is cut —
low stock and still-reserved included, though both are derived. Ties sort by
id, so walking the pages yields every row exactly once
(`test/pagination.test.ts`). Warehouses and suppliers are short master lists
and come whole.

Validation failures return `422` with `{error, details: [{field,
message}]}`; state conflicts (receiving a draft, deleting an ordered PO)
return `409`.

## Scripts

| Script            | What it does                                            |
| ----------------- | ------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch)                             |
| `npm run dev:web` | Vite dev server with `/api` proxy                       |
| `npm run seed`    | Create/seed the SQLite database (skips non-empty DBs)   |
| `npm run build`   | Type-check (client + server) and build both to `dist/`  |
| `npm start`       | Run the production server (serves API + built client)   |
| `npm test`        | Ledger-invariant + API tests (Vitest, in-memory SQLite) |

The tests prove the properties that matter: every reported level equals
the SQL sum of its movements, transfers conserve totals and reject
insufficient stock atomically, PO receiving drives status and stock
correctly, over-receipt and note-less adjustments are 422s, and every
endpoint is 401 without a session.

## Deploy notes

This is an *internal* tool — put it behind your VPN or reverse proxy.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`) and `COOKIE_SECURE=true`, and terminate TLS in
  front (Caddy/nginx).
- Not a fit for serverless platforms: SQLite wants a persistent filesystem.

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: stock below the reorder point waits for `edit` and is told in the digest on the movement that caused it; a stock correction goes to `manage`. Counted from the rows on every request,
told once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

Kept out deliberately to stay a 4–5 week module. If you need any of
these, that's commissioned work — exactly the kind 0815software does:

- **A local user table, per-warehouse permissions** — standalone this
  ships a single staff admin; several people with their own levels come
  from PS-01 (see [Users and access levels](#users-and-access-levels)).
- **More about a warehouse or supplier than its name** — no bin locations, no
  addresses or terms. Both are added and renamed in the app; neither is ever
  deleted, and a warehouse's code is fixed once stock moved there, because
  other modules name it by that code (`test/sites.test.ts`).
- **Pick/pack flows and backorder management** — reservations say what is
  promised and what is short; picking lists and automatic backorders are
  commissioned work. Goods leave through a delivery note in MOD-17, booked
  here as a goods issue (below).
- **Bin/shelf locations within a warehouse** — granularity is the
  warehouse, not the rack.
- **Costing and valuation** — no purchase prices, FIFO/moving average or
  stock value reports.
- **Label printer drivers (ZPL/EPL), GS1-128 with application identifiers,
  ERP/webshop integrations** — labels print through the browser; the clean
  REST API is the integration point.

## Barcodes: scanning and labels

Products may carry their manufacturer's **GTIN** (EAN-13, EAN-8, UPC-A,
GTIN-14); one with a wrong GS1 check digit is refused when it is entered,
and a GTIN belongs to one product only.

- **Scanning.** A handheld scanner types the code and Enter into the scan
  field (works in every browser); where the browser has `BarcodeDetector`,
  the device camera reads it too. `GET /api/products/lookup` resolves a GTIN
  or a SKU. On the stock overview a scan opens the product; on a purchase
  order being received it counts one unit in on that product's line.
- **Labels.** Every product prints a label from its page: the GTIN as
  EAN/UPC, or — without one — the SKU as Code 128.

`test/barcode.test.ts` pins the check digits and every encoder (EAN-13,
EAN-8, UPC-A, Code 128 with set C for digit runs) against vectors from
python-barcode, an independent implementation, so the labels scan rather
than merely look right.

## Reservations

Stock promised to an order in MOD-17 before it is delivered
(`server/reservations.ts`, pinned by `test/reservations.test.ts`):

- **Derived, never stored: what is still reserved.** A reservation records
  what the order needs of a product in total; still reserved = that minus
  what goods issues for the same order took. A delivery lowers it without
  anyone writing anything.
- **Available = on hand − still reserved**, shown on the stock overview. It
  may go below zero — an order is a fact even when stock is short — and
  that is the shortage made visible.
- **First come, first served.** A goods issue may use its own order's
  reservation as far as the stock on hand covers it after everything reserved
  *before* it — a later order over the same scarce article cannot block it.
  Beyond that reservation, or without one, it takes only what nobody has
  reserved. A reservation given back and made again queues anew.
- **Idempotent.** Setting an order's reservation again replaces it (products
  dropped from the order are released); releasing a cancelled order twice
  changes nothing. Each change names the person.
- Adjustments and transfers still only refuse going below zero physically;
  they are stock corrections, not sales.

## Goods issue for a delivery note (MOD-17)

`POST /api/goods-issues` (machine token) books the stock side of a delivery
note written in MOD-17 Orders & Delivery Notes (`server/goods-issues.ts`,
pinned by `test/goods-issues.test.ts`):

- **All or nothing.** Every SKU must exist and every line must be covered in
  the warehouse; otherwise nothing is booked and the 422 names each line.
  Stock never goes below zero here, as with an adjustment.
- **Once per delivery.** UNIQUE (source, reference) — a retry returns the
  first booking (200) instead of issuing the goods twice.
- **Taken back once.** `POST /api/goods-issues/cancel` writes the opposite
  movements when the delivery note was cancelled; the order's reservation counts
  the goods as open again, and the number issues nothing any more (409).
- **Names the person** who wrote the delivery note, on the issue, the
  movement note and the audit trail — never a service account.
- One negative `goods_issue` movement per product, with the delivery note
  number as reference. A database from before this rebuilds `movements` once
  on start (SQLite cannot alter a CHECK), rows and ids unchanged.

## Goods receipt for a purchase order (MOD-06)

`POST /api/goods-receipts` (machine token) is the mirror: it books the stock
lines of a goods receipt recorded against a purchase order in MOD-06
Procurement (`server/goods-receipts.ts`, pinned by
`test/goods-receipts.test.ts`). All or nothing (every SKU and the warehouse
must exist), once per receipt (UNIQUE source + reference — the receipt
number `PO-…/WE-n`), naming the person who received the goods. One positive
`receipt` movement per product with the receipt number as reference; this
module's own purchase orders are not touched — MOD-06 keeps that PO's
progress.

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
| `stock_find` | Products by SKU or name with on hand, reserved, available, low | `GET /api/stock` | `view` | read |
| `stock_low` | Products at or below their reorder point | `GET /api/stock` | `view` | read |
| `stock_check` | One product's stock per warehouse | `GET /api/products/:id` | `view` | read |
| `stock_movements` | One product's ledger, newest first | `GET /api/products/:id/movements` | `view` | read |

Not offered: bookings, transfers, receipts, purchase orders, CSV export —
they change the ledger or hand out bulk data, and stay in the screen.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

## Platform integration (optional)

When `AUDIT_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, this module records key
state changes on [PS-07 Audit Log](../../platform/ps-07-audit-log) via the
shared [`@0815software/platform-clients`](../../platform/clients) package.
Calls are best-effort and opt-in — unset, the module runs standalone with no
outbound calls. See `server/platform.ts`.

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:inventory-management:view` | `view` | read everything, change nothing |
| `module:inventory-management:edit` | `edit` | the day-to-day work: create, update, delete |
| `module:inventory-management:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

`module:*:<level>` grants a level in every module. Reads need `view`, any other
method needs `edit`. This module needs no rule beyond the method default and sign-out; the policy is still one file, [`server/access.ts`](./server/access.ts). A refused request answers **403**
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
