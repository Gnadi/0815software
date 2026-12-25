# MOD-17 · Orders & Delivery Notes

The step between the accepted offer and the invoice. An order is confirmed —
from an accepted MOD-13 offer, cent for cent, or entered by hand — and then
delivered in as many delivery notes (Lieferscheine) as it takes. Each delivery
note is billed on its own in MOD-04: one invoice per delivery, exactly once.

```
MOD-13 offer (accepted) ──import──▶ order AB-2026-0001
                                     ├─ delivery note LS-2026-0001 ──▶ MOD-04 draft
                                     ├─ delivery note LS-2026-0002 ──▶ MOD-04 draft
                                     └─ cancel the rest (manage)
```

Part of the [0815software module catalogue](../README.md). AGPL-licensed,
runs on its own, and follows the conventions of every other module: one Node
process, one SQLite file, no external services unless you wire them.

## Stack

| Layer   | Choice |
| ------- | ------ |
| API     | Node 22.13+ · Express 5 · TypeScript (strict) |
| Storage | better-sqlite3 (single file) |
| UI      | React 19 · Vite |
| Tests   | Vitest + Supertest |

## Quickstart

```sh
cd modules/mod-17-orders-delivery
npm install
npm run dev:api     # API on http://localhost:3017
npm run dev:web     # UI on http://localhost:5187 (proxies /api)
npm test
```

Local dev login: `admin` / `admin`.

## Data model

- `orders` — the confirmation: number, date, the customer as they ordered
  (a frozen copy, plus the identity they came with for PS-11), their own
  order number, the offer it came from, `open` / `cancelled`, and the
  `language` its confirmation was written in (a delivery note has its own).
- `order_lines` — what was ordered: quantity, unit price, line discount, VAT,
  and the MOD-03 article number (`sku`, null for a service).
- `settings` — what the admin set on the Settings screen, and who.
- `delivery_notes` · `delivery_note_lines` — what left on which day; set once
  by MOD-04 when it takes a delivery over (`invoiced_at`, `invoice_reference`),
  and what MOD-03 answered to its goods issue (`stock_status`, `stock_error`).
- `order_events` — append-only history: confirmed, delivered, invoiced,
  cancelled — each with the person.
- `counters` — the gapless numbers, per kind (`AB`, `LS`) and year.

## Rules the tests pin (`test/api.test.ts`)

- **Derived, never stored.** Delivered and open quantity per line, and the
  status (open → partly delivered → delivered), come from the delivery notes
  on every read. Only *cancelled* is stored — a decision, not a sum.
- **Never delivered past the order.** A delivery note takes at most what is
  open on each line, a line once, and only lines of its own order; quantities
  are compared in thousandths, so 0.7 + 0.8 of 1.5 is exactly all of it.
- **Documents are fixed and numbered.** `AB-<year>-<n>` and `LS-<year>-<n>`,
  gapless — a refused document consumes no number. No route edits or
  deletes an order or a delivery note. A delivery note is dated when the
  goods left: not in the future, not before the order.
- **A wrong delivery note is cancelled, not edited** (`manage`,
  `test/cancel-delivery.test.ts`). It keeps number and lines, with the reason
  and the person, and prints as cancelled; its quantities are open again, it can
  no longer be billed, and MOD-03 takes the goods back — tried again every five
  minutes while MOD-03 is away, and by *Book back*. Billed already, the draft or
  invoice in MOD-04 goes first. The same form sent twice (a retry after a
  timeout, `request_key`) writes one note.
- **Cancelling stops what is still open** (`manage`): written delivery notes
  stay valid and billable; a fully delivered order has nothing to cancel.
- **A customer can be erased, an order cannot** (`test/erase.test.ts`): name,
  contact, address and notes go, number, lines and deliveries stay — not while
  the order is open, nor before its retention period is over
  (`server/retention.ts`: DE 8 years, AT 7, else 10, by the seller's VAT ID).
- **The offer comes over exactly.** Only an `offer` transfer becomes an order;
  its lines and totals must add up (`validateTransfer`), and an offer becomes
  at most one order (idempotent on `<module>:<offer number>`).
- **The delivery goes out exactly.** `GET /api/delivery-notes/:number/transfer`
  (machine token) is a valid `delivery` transfer — the delivered quantities
  at the order's prices and discounts, the customer with the identity it
  arrived with. MOD-04 bills it once; the hand-back is recorded once, naming
  the person who billed it. The transfer names the offer behind the order, so
  an offer already billed as a whole is not billed again by delivery. When that
  invoice is cancelled or its draft deleted, MOD-04 says so and the delivery is
  *not invoiced* again.
- **Stock follows the delivery note, never the other way round**
  (`test/settings-stock.test.ts`). With booking on and MOD-03 wired, writing a
  delivery note issues its article lines (services are skipped) from the
  warehouse set, in the name of whoever wrote it. Short stock or MOD-03 down
  does not refuse the delivery — it happened — but marks the note *failed*
  with MOD-03's reason; *Book stock* retries, and MOD-03 books each note once.
  An article number set on a line later reaches the deliveries from then on.
- **Stock is reserved when an order is confirmed** (with reserving on in
  Settings and MOD-03 wired; `test/settings-stock.test.ts`). The ordered
  quantity per article goes to MOD-03, which derives what is still reserved
  as deliveries go out — each delivery note names its order. Changing an
  article number reserves again; cancelling releases, and so does the last
  delivery. What was delivered without being booked is no longer reserved
  either; a delivery whose booking failed stays reserved until it is booked. A
  release MOD-03 did not take is tried again every five minutes, and *Release
  again* does it at once. A shortage never
  refuses the order: it is recorded as *short* with what is missing, a
  failure as *failed*, and *Reserve again* retries.
- **The letterhead: Settings > PS-11 > environment, field by field**
  (`test/seller.test.ts`). What the admin sets wins; otherwise the stack's
  `self` party in PS-11 Customers (as in MOD-04); otherwise `SELLER_*`. A
  blank field in PS-11 falls through rather than blanking the letterhead; an
  unreachable PS-11 keeps the last party it gave, while "no party" restores
  the environment. Without `CUSTOMERS_URL` no call is ever made. A
  warehouse MOD-03 does not have is refused, and so is saving one while
  MOD-03 cannot be asked.
- Who may do what is decided in one file (see below), proven on the real routes.

## Users and access levels

Standalone, this module has one login — the local admin — and it manages
everything. With PS-01 Identity wired (`IDENTITY_URL` + `IDENTITY_ORG`), every
person signs in as themselves and gets the level PS-01 grants them here:

| PS-01 permission | Level | May |
| --- | --- | --- |
| `module:orders-delivery:view` | `view` | read everything, change nothing |
| `module:orders-delivery:edit` | `edit` | confirm orders, write delivery notes |
| `module:orders-delivery:manage` or `platform:admin` | `manage` | also what `server/access.ts` reserves |

Reads need `view`, any other method needs `edit`, and
[`server/access.ts`](./server/access.ts) names the exceptions
(`POST /api/orders/:id/cancel` and `PUT /api/settings` → `manage`). A refused request answers **403**;
`GET /api/me` reports the caller's `access`, and the UI hides what they cannot
do. The contract is [`docs/ACCESS-LEVELS.md`](../../docs/ACCESS-LEVELS.md).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3017` | API port |
| `DATABASE_PATH` | `./data.db` | SQLite file |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin` | local admin login |
| `SESSION_SECRET` | dev default | session HMAC key — **required** in production |
| `SESSION_TTL_HOURS` | `12` | session lifetime |
| `SESSION_REVALIDATE_SECONDS` / `SESSION_REVALIDATE_GRACE_SECONDS` | `60` / `900` | with PS-01: how often a session is checked again there, and how long it outlives a PS-01 that does not answer |
| `IDENTITY_URL` / `IDENTITY_ORG` | — | sign in through PS-01 Identity |
| `IDENTITY_PERMISSION` | — | legacy: one permission that admits as `manage` |
| `AUDIT_URL` / `PLATFORM_SERVICE_TOKEN` | — | record changes on PS-07 Audit Log, with this module's own token |
| `PEER_TOKEN` | — | what this module presents to other modules; who may ask it is `PEER_CALLERS` (server/peer-callers.ts) |
| `OFFERS_URL` | — | MOD-13 Offers, to confirm an accepted offer as an order |
| `CUSTOMERS_URL` | — | PS-11 Customers: its `self` party is the letterhead (below Settings) |
| `SELLER_REFRESH_MS` | `300000` | how often that party is re-read |
| `INVENTORY_URL` | — | MOD-03 Inventory, to book delivery notes as goods issues (switched on, and the warehouse chosen, in Settings) |
| `SELLER_NAME` / `SELLER_ADDRESS` / `SELLER_VAT_ID` | placeholders | the default letterhead (`\|`-separated address), shared with MOD-04 and MOD-13 — the admin overrides it in Settings |
| `SHELL_ORIGIN` | — | MOD-15/16 shells allowed to embed this module |
| `BUSINESS_TIMEZONE` | `Europe/Berlin` | IANA zone "today" is read in: order and delivery dates, the year a number counts in. An unknown zone stops the start |

## API

The screens are in English and German, in the reader's language
([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)). Order confirmation and delivery
note follow `DEFAULT_LANGUAGE`; each keeps the language it was written in
(`language` on its row), so a later change of the setting does not translate a
paper the customer already has (`test/document-language.test.ts`). The history
is kept in English and translated where it is shown.

| Method & path | Level | Purpose |
| --- | --- | --- |
| `POST /api/login` · `GET /api/auth-mode` | public | sign in; which credentials apply |
| `GET /api/me` | view | who is signed in, and their `access` |
| `GET /api/orders` | view | one page; `?status=`, `?search=`, `?limit=`, `?offset=` → `{orders, total, limit, offset}` |
| `GET /api/orders/:id` · `GET /api/orders/:id/pdf` | view | detail with lines, deliveries, history; the order confirmation |
| `POST /api/orders` | edit | confirm an order entered by hand |
| `GET /api/vat-rates` | view | what the seller's country charges (`shared/vat.ts`), and its standard rate |
| `POST /api/orders/import-offer` | edit | `{offer_number}` — confirm an accepted MOD-13 offer (501 without `OFFERS_URL`) |
| `POST /api/orders/:id/delivery-notes` | edit | `{lines:[{order_line_id, quantity}], delivered_on?, note?, request_key?}` |
| `GET /api/delivery-notes/:id/pdf` | view | the delivery note, without prices |
| `POST /api/orders/:id/reserve-stock` | edit | reserve (again) the order's articles in MOD-03 (501 without `INVENTORY_URL`) |
| `POST /api/delivery-notes/:id/cancel` | manage | `{reason}` — 409 once billed |
| `POST /api/delivery-notes/:id/book-stock` | edit | book (again) its goods issue in MOD-03, or its return once cancelled (501 without `INVENTORY_URL`) |
| `PUT /api/orders/:id/lines/:lineId/sku` | edit | `{sku}` — map a line to a MOD-03 article (empty = service) |
| `GET /api/settings` | view | letterhead (with each field's source), stock booking, MOD-03's warehouses |
| `PUT /api/settings` | manage | `{seller_name, seller_address[], seller_vat_id, stock_booking, stock_warehouse}` |
| `POST /api/orders/:id/cancel` | manage | `{reason}` — cancel what is still open |
| `POST /api/erasures` | manage | `{subject, dry_run?}` → `{erased, kept: [{ref, until}]}` — take a customer (email, contact or name) out of the orders |
| `GET /api/delivery-notes/:number/transfer` | machine token | the delivery as a `delivery` document transfer |
| `POST /api/delivery-notes/:number/invoiced` | machine token | `{reference, actor}` — MOD-04 took it over (idempotent) |
| `POST /api/delivery-notes/:number/invoice-withdrawn` | machine token | `{reference, actor}` — that invoice is gone; ignored unless it is the one recorded |
| `GET /api/summary` | machine token | what a shell shows (`docs/SHELL-CONTRACT.md`) |

The order list is paged: `limit` defaults to 50, at most 200, `offset` from 0,
and `total` counts every order the search and status match; out-of-range or
non-integer values are a 422. The delivery status is derived in SQL from the
delivery notes, in thousandths as `milli` compares, so the filter runs before
the page is cut (`test/paging.test.ts`). The search is a case-insensitive
`LIKE` on number and customer, as in the other modules — SQLite folds only
ASCII letters, so `ö` does not find `Ö`.

## Scripts

`dev:api`, `dev:web`, `seed`, `build`, `start`, `backup`, `test`.

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: open orders with something left to deliver wait for `edit`; a confirmed order is told to dispatch now. Counted from the rows on every request,
told once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

- **Several warehouses per order.** One warehouse per installation reserves
  and issues the goods; picking lists and backorder automation are
  commissioned work.
- **Returns.** Goods that were delivered and come back are a credit note in
  MOD-04 (and, later, a return document); cancelling a delivery note is for one
  that was wrong.
- **Changing an order.** Lines are fixed once confirmed. A different order is
  a cancellation of the rest and a new order.
- **Prices other than the order's.** A delivery is billed at the price
  ordered; surcharges or freight are added on the MOD-04 draft before it is
  sent.
- **Shipping carriers, tracking numbers, pick lists.** Commissioned work.

## Platform integration (optional)

Every integration is opt-in and best-effort: unset, the module runs
standalone with no outbound calls. PS-01 Identity for sign-in and access
levels, PS-07 Audit Log for the activity trail, PS-11 Customers for the
letterhead. Peers: MOD-13 Offers
(`OFFERS_URL`) for the import; MOD-03 Inventory (`INVENTORY_URL`) for goods
issues; MOD-04 Invoice & Billing calls this module
with `ORDERS_URL` set on its side.

What each one missing means — the module itself never needs any of them:

| Not wired | What happens |
| --- | --- |
| MOD-13 (`OFFERS_URL`) | orders are entered by hand; *Confirm offer* answers 501 |
| MOD-03 (`INVENTORY_URL`) | orders and delivery notes are written, no stock is reserved or booked; *Reserve again* / *Book stock* answer 501 |
| MOD-04 (no `ORDERS_URL` there) | delivery notes are printed and billed by hand; they show *not yet invoiced* |
| PS-11 (`CUSTOMERS_URL`) | the letterhead is Settings, then `SELLER_*` |
| PS-01 / PS-07 | the local admin signs in; no audit trail |

`test/seller.test.ts` and `test/settings-stock.test.ts` run these cases with
nothing wired, and the stack smoke test boots the module with no URLs at all.

`GET /api/subject-export`, for the operator's token alone, answers what this module
holds about one person ([`docs/SUBJECT-EXPORT.md`](../../docs/SUBJECT-EXPORT.md)); the
rule for each table is in `server/subject-rows.ts`.

## The shell contract — appearing on a dashboard

`GET /api/summary` (machine token) and, with `SHELL_ORIGIN` set, the
handoff routes. See [`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).

## MCP tools

AI assistants reach this module through `/mcp` (docs/MCP-CONTRACT.md) with
the signed-in person's own level. Every tool is an existing route.

| Tool | Route | Level | Does |
| --- | --- | --- | --- |
| `orders_find` | `GET /api/orders` | `view` | Search orders by number, customer or customer reference |
| `orders_get` | `GET /api/orders/:id` | `view` | One order: lines delivered and open, delivery notes, reservation |

Not offered: creating, delivering, cancelling or handing over to billing — each
moves goods or money and stays in the screen.

## License

AGPL-3.0-or-later © 2026 0815software. See [LICENSE](./LICENSE).
