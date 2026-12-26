# MOD-07 · Storefront

Product catalogue, cart, checkout, and order management. No SaaS fees,
no revenue cut. Part of the [0815software](https://0815software.com)
module catalogue — standard business software, AGPL-licensed, always
free.

One app, two faces on one port: the **public shop** (no login, no
accounts — an anonymous signed cart cookie and a signed order-lookup
link are all the identity a guest ever needs) and the **admin** (single
staff login: products, categories, orders).

Seven correctness properties are the point of this module, and the test
suite proves each of them:

1. **Prices are snapshotted into order lines at checkout.** An order
   line copies sku, name, gross unit price and VAT rate out of the
   catalogue in the checkout transaction — a later price change never
   alters an existing order.
2. **No overselling — checkout is atomic.** One SQLite transaction
   validates every cart line against current stock and decrements it.
   If ANY line cannot be fulfilled, the whole checkout fails with a 422
   listing every offending item and nothing is decremented. A database
   CHECK (`stock >= 0`) is the backstop underneath. Cancelling an
   unshipped order restores stock exactly; cancelling a shipped one is
   a 409.
3. **Totals are never stored, they are derived.** Net, VAT-per-rate and
   gross are always recomputed from the order lines and the shipping costs by one shared money
   function used by the API, the cart preview and the CSV export — so
   they cannot drift.
4. **Guest lookup is capability-based.** The order confirmation hands
   out a signed token once; the status endpoint answers only to
   `ref + valid token`, and a wrong or missing token is the same 404 as
   an unknown ref — refs leak nothing.
5. **Money received is never lost sight of, and never booked twice.** An
   online payment is on record here before it is started; `orders.payment_ref`
   is UNIQUE; what an order can no longer take is parked for a refund
   (`test/platform.test.ts`).
6. **Taking a payment off an order leaves a trace.** `order_refunds` is
   append-only and says who gave back what, when and under which reference —
   only then can the order be cancelled and restocked. A part given back is a
   row too; what is left is computed from them, and an answer that got lost
   sends no money twice (`test/platform.test.ts`).
7. **Nobody orders without being told what they are owed.** The shop cannot be
   opened to consumers while a mandatory text is blank, a buyer pays the total
   they were shown or is asked again, and every order names the version of the
   texts it was placed under (`test/legal.test.ts`).

## Stack

Deliberately standard and boring (same as MOD-01 … MOD-06):

| Layer    | Choice                                        |
| -------- | --------------------------------------------- |
| Frontend | Vite + React 19 + TypeScript (strict)         |
| API      | Node + Express 5                              |
| Storage  | better-sqlite3 (single file, zero services)   |
| Styling  | Hand-rolled CSS, no framework                 |
| Tests    | Vitest + Supertest                            |

Runtime dependencies: `express`, `better-sqlite3`, `react`,
`react-dom`. That's all — no payment SDK, no CDN, no external services.

**Product images:** none, deliberately — no binary files in this
repository. Every product renders a generated inline-SVG placeholder
(monogram initials on the product's optional `accent` color) via
`src/components/ProductMark.tsx`. That component is the one standard
place to plug in real images: swap the SVG for an `<img>`, and add an
image URL/path column next to `accent` in `products`.

## Quickstart

Requires Node 22.13+.

```sh
cd modules/mod-07-storefront
npm install
npm run seed          # creates ./data.db with example data (idempotent)

# terminal 1 — API on :3007
npm run dev:api

# terminal 2 — UI on :5197 (proxies /api to :3007)
npm run dev:web
```

Open http://localhost:5197 for the shop; the admin lives at
http://localhost:5197/admin (local-dev default credentials
**admin / admin**).

Production-style single process (API + built client on one port):

```sh
npm run build
npm start             # http://localhost:3007
```

In development the server seeds an empty database on first start, so
`npm run seed` is optional. No binary database file is committed; delete
`data.db` at any time to start fresh.

In production it starts empty: example data loads there only with
`DEMO_DATA=true` (a public demo) — `server/guard.ts`.

## Data model

No stored derived state:

```
categories      name, position
products        sku, name, description, unit_price_cents (GROSS,
                VAT included), vat_rate (0|4.9|7|10|13|19|20), stock, category,
                accent (placeholder color), archived flag
carts           anonymous server-side carts (signed cookie holds the id)
cart_lines      cart × product → quantity           (live prices, never snapshotted)
orders          ref (ORD-<year>-<seq>, gapless), status, customer name,
                email, shipping address, buyer (business | consumer) with
                company and VAT ID, settings_id (the texts it was placed
                under), paid_at + paid_by (who said
                the money arrived), payment_ref (the PS-08 intent that
                paid it, UNIQUE), cancelled_at, shipping_cents (gross, frozen)
order_lines     SNAPSHOT: product, sku, name, quantity,
                unit_price_cents, vat_rate — frozen at checkout
order_events    append-only status history (placed, confirmed, …), each
                with its actor: the admin, or 'customer' for checkout
order_payments  the PS-08 intents started for an order: intent id, public id
                (UNIQUE), amount, PS-08's last status, problem, refund_by,
                refund_pending_cents                                     (only with PAYMENTS_URL set)
order_refunds   append-only: money given back, in full or a part of it, a
                part the bank sent back to us, or a mistaken "paid" taken
                off — date, reference, person, and the payment it undid
shop_settings   append-only, the latest applies: seller, audience, terms,
                privacy, withdrawal, shipping
withdrawals     consumers' withdrawals as declared, and who handled them
mails_sent      which confirmations and receipts PS-03 has taken over
order_counters  year → last_seq                     (the ref source)
```

**Money** is integer cents everywhere; euros exist only at the
rendering edge. The stored price is
the **gross sticker price** (VAT included) and VAT is *extracted* per
rate — the Austrian/German B2C convention. Business buyers see the net
price beside it, and net, VAT and gross before they order:

- line gross = `quantity × unit_price_cents` (integers — exact),
- per rate: net = `round(gross base × 100 / (100 + rate))`,
  VAT = gross base − net — computed once per rate on the tax base,
- order: gross = Σ gross bases, VAT = Σ VAT, net = gross − VAT.

**Shipping costs** are one gross amount per order, free from a goods value if
you like (Admin → Shop settings; 0 until set). They stand beside the price, in
the cart, in the total above the order button, in the mail and in the export,
and are frozen with the order. They carry the tax of the goods they go with
(UStAE 3.10 Abs. 5); with goods at several rates they are spread in proportion
to the goods' value before the VAT is extracted — the usual way; ask your tax
adviser if you mix rates (`test/shipping.test.ts`).

**Derived, never stored:** order totals and the VAT breakdown (from the
snapshot lines), payment status (`paid` from `paid_at`, `refunded` from the
row in `order_refunds` that ended the last payment, else `unpaid`), what was
given back of a payment that stands, cart totals and item
counts (from the live catalogue).

## Checkout rules

- The cart is server-side; the browser holds only a signed cart id in
  the `mod07_cart` cookie (HttpOnly, HMAC-signed — a tampered cookie is
  simply "no cart").
- Cart operations validate against **live** stock: adding or updating
  beyond availability is a 422 that names the available quantity.
  Carts always show current prices — nothing is locked until checkout.
- Checkout (who orders, name, email, shipping address — no account) runs as ONE
  transaction: re-validate every line against current stock (any
  shortage → 422 listing all offending items, nothing decremented),
  decrement stock, draw the next gapless `ORD-<year>-<seq>` ref,
  snapshot the lines, append the `placed` event, delete the cart.
- The browser sends the total it showed (`expected_gross_cents`); if prices
  moved since, the order is refused with 409 and the page shows the new total.
- **Payment** is on invoice by default (zero external services): orders are
  placed `unpaid`, and an admin marks them paid. **With PS-08 Payments**
  (`PAYMENTS_URL`) the buyer chooses: online — they go straight to the payment
  page and come back to their order — or on invoice. An outage of PS-08 still
  places the order; it can be paid from its status page.
- The confirmation page shows the order ref plus a signed lookup link
  (`/order/<ref>?token=…`) — the guest's only key to the order.

## Whom the shop sells to, and what it tells them

**Admin → Shop settings** holds the seller's details and texts. Two modes:

- **Businesses only** (default). Every buyer names a company and confirms that
  they order for a business; without that the order is refused.
- **Everyone.** The buyer says whether they order for a company or privately.
  Saving this mode is refused until seller, phone, terms, privacy, right of
  withdrawal and shipping note are all filled in.

What the pages then do, and why:

| On the page | Because of |
| --- | --- |
| Items, prices, VAT, total and shipping note directly above the button | § 312j Abs. 2 BGB, § 8 Abs. 1 FAGG |
| The order button reads **Zahlungspflichtig bestellen**, nothing else | § 312j Abs. 3 BGB, § 8 Abs. 2 FAGG |
| **Vertrag widerrufen** in the footer and on a consumer's order; the form sends with **Widerruf bestätigen** and answers with a receipt | § 356a BGB (since 19 June 2026), § 13a FAGG (since 1 October 2026) |
| Confirmation mail with the contract's content, and the withdrawal receipt by mail | § 312i Abs. 1 Nr. 3, § 312f Abs. 2, § 356a Abs. 4 BGB; § 10 ECG |
| Imprint, terms, privacy, withdrawal and shipping linked on every page | § 5 DDG, § 5 ECG |

The shop shows what the seller entered; it does not write or check legal
texts. **Not included for consumer shops:** the EU's harmonised notice on the
statutory guarantee, and the label for a manufacturer's longer one (since 27
September 2026; § 4 Abs. 1 Z 12 and 12a FAGG, Directive (EU) 2024/825) — put them
on your own pages. While something usual is missing, the settings page and the server log
say so.

**Mails** need PS-03 (`NOTIFICATION_URL`). One it did not take stays due for
three days and is sent on the next tick, once. Without PS-03 the pages
themselves are the receipt, which is not enough for a shop open to consumers —
the settings page warns.

**Languages.** Shop and admin are in English and German; a visitor gets their
browser's language and can choose another beside the shop's name (not while
that would lose what they typed, or a confirmation page). The two mails follow
the company's language, `DEFAULT_LANGUAGE`, like the seller's own texts in
them. The three words of the law above are on their buttons in every language.

**A withdrawal is always taken**, whether or not its order is found, and never
judged by the software: it waits under Admin → Withdrawals (and in the staff's
inbox) until a person marks it handled. The public answer does not say whether
the order exists. One address gets at most three receipts by mail a day, so the
form cannot be used to flood a stranger.

## Order lifecycle

```
placed ──▶ confirmed ──▶ shipped ──▶ delivered
   │            │
   └────────────┴── cancel (restores stock) ──▶ cancelled
```

- Transitions are strictly one step forward; skipping (delivered before
  shipped) or moving backwards is a 422.
- Cancelling is allowed while `placed` or `confirmed` and restores the
  stock in the same transaction; cancelling `shipped`/`delivered` is a
  409 (the goods left the building — returns are out of scope).
- A **paid** order cannot be cancelled either (409) until the money went
  back. An online payment is refunded through PS-08; for the rest
  somebody has sent the money and records it with date and reference. Either may
  be a part: the order then stays paid, shows what went back, and counts with
  the rest in the revenue; the part that empties it makes it `refunded`. A payment
  marked by mistake is taken off as a `correction`, which is not possible for
  an online payment: that money did arrive.
- Cancelling an order or marking it paid closes a payment page that is still
  open. If the customer was quicker, the order is paid and the cancel refused.
- `mark-paid` records `paid_at` and `paid_by` once (again → 409;
  cancelled → 409).
- Every transition appends to `order_events` with the person who made
  it — the history is append-only and shown to both admin and guest (the
  guest sees status and time, not staff names).

## Features

- **Shop** — catalogue with category filter chips and search, product
  detail with stock display, cart with live availability warnings,
  checkout form, confirmation with the signed status link, guest order
  status page (items, totals, status history).
- **Admin · Orders** — list with status/payment filters and search,
  CSV export (respects the active filters), detail with snapshot lines,
  VAT breakdown, shipping address, status history; one-click next-step
  transition, mark-paid, cancel + restock.
- **Admin · Products** — CRUD with validation (unique SKU, gross price,
  VAT rate, accent color), relative stock adjustments (never below
  zero), archive flag (hidden from the shop, old orders intact);
  deleting a product referenced by orders is a 409.
- **Admin · Categories** — CRUD with position ordering; deleting a
  non-empty category is a 409.
- **Auth** — single staff login from env vars; signed session
  cookie naming a row in this database, so signing out ends it (`mod07_session`, HttpOnly, SameSite=Lax,
  optional Secure). All `/api/admin/*` routes except
  login answer 401 without it.

## Configuration

All via environment variables (see [`.env.example`](.env.example)):

| Variable            | Default                | Purpose                                  |
| ------------------- | ---------------------- | ---------------------------------------- |
| `PORT`              | `3007`                 | API / production server port             |
| `DATABASE_PATH`     | `./data.db`            | SQLite file (created on demand)          |
| `ADMIN_USERNAME`    | `admin`                | Admin login user                         |
| `ADMIN_PASSWORD`    | `admin`                | Admin login password — **change in prod**|
| `SESSION_SECRET`    | `dev-secret-change-me` | HMAC key for session cookie, cart cookie AND order-lookup tokens |
| `BUSINESS_TIMEZONE` | `Europe/Berlin`        | Zone days are read in (order number year, day of a refund); an unknown zone stops the start |
| `SESSION_TTL_HOURS` | `12`                   | Admin session lifetime                   |
| `COOKIE_SECURE`     | `false`                | Set `true` behind HTTPS                  |
| `PUBLIC_BASE_URL`   | `http://localhost:<PORT>` | Where customers reach the shop: the way back from the payment page, and the links in mails |

Rotating `SESSION_SECRET` invalidates admin sessions, guest carts and
every order-lookup link already handed out. The server prints a warning
on startup while the default password is in use. The dev server does
not load `.env` files by itself — export the variables in your shell or
use `node --env-file`.

## API

JSON in/out, money is integer cents. Two route groups:

**Public (`/api/shop`, no auth):**

```
GET    /api/health
GET    /api/shop/categories                 with per-category product counts
GET    /api/shop/products                   ?category=<id>&search=
GET    /api/shop/products/:id               404 for unknown or archived
GET    /api/shop/cart                       live prices + availability + derived totals
POST   /api/shop/cart/items                 {product_id, quantity} — creates the cart
                                            and sets the signed mod07_cart cookie;
                                            over-stock → 422 with items[{available}]
PUT    /api/shop/cart/items/:productId      {quantity} (0 removes) — over-stock → 422
DELETE /api/shop/cart/items/:productId
GET    /api/shop/config                     seller, texts, audience, online payment and mail on/off
POST   /api/shop/checkout                   {buyer: business|consumer, company, vat_id?, name,
                                            email, address, payment?: online|invoice,
                                            expected_gross_cents?}
                                            → 201 {ref, token, order, payment}; send the
                                            customer to payment.checkout_url if there is one;
                                            any shortage → 422 with ALL offending items,
                                            another total than expected → 409, nothing changed
GET    /api/shop/orders/:ref?token=…        guest status; wrong/missing token → 404
POST   /api/shop/orders/:ref/pay            {token} — pay (again): the open payment page or a new one
POST   /api/shop/withdrawals                {name, email, order_ref, scope?} → 201, the receipt
```

**Admin (`/api/admin`, session cookie required except login):**

```
POST   /api/admin/login                     {username, password} → mod07_session cookie
POST   /api/admin/logout
GET    /api/admin/me

GET    /api/admin/vat-rates                 rates of the seller's country, and its standard rate
GET    /api/admin/categories
POST   /api/admin/categories                {name, position?}
PUT    /api/admin/categories/:id
DELETE /api/admin/categories/:id            409 if it has products

GET    /api/admin/products                  ?search=&category=&limit=&offset= → {products, total,
                                             limit, offset}, by SKU
POST   /api/admin/products                  {sku, name, description?, unit_price_cents,
                                             vat_rate, stock?, category_id, accent?,
                                             archived?}
GET    /api/admin/products/:id
PUT    /api/admin/products/:id              never the stock: a figure other than the current one → 409
POST   /api/admin/products/:id/stock        {delta} — relative; below zero → 422
DELETE /api/admin/products/:id              409 if referenced by order lines

GET    /api/admin/orders                    ?status=&payment=&search=&limit=&offset= → {orders,
                                             total, limit, offset}, newest reference first
GET    /api/admin/orders/export.csv         same filters, every row (not paged), RFC-4180, derived totals
GET    /api/admin/orders/:id                snapshot lines, VAT breakdown, events
GET    /api/admin/orders/:id/payments       its PS-08 payments: status, booked, problem, refund_by
POST   /api/admin/orders/:id/status         {status} — next step only, skip → 422
POST   /api/admin/orders/:id/cancel         restores stock; shipped/delivered/paid → 409
POST   /api/admin/orders/:id/mark-paid      once; again or cancelled → 409
POST   /api/admin/orders/:id/refund         {kind?: refund|correction, amount_cents?, date?, reference,
                                            expected_refunded_cents?} — no amount: all that is
                                            left; online payments go back through PS-08 (202
                                            while under way)
POST   /api/admin/orders/:id/payments/:publicId/refund   money parked with a `problem`

GET    /api/admin/withdrawals               ?limit=&offset= — open ones first
POST   /api/admin/withdrawals/:id/handled   once; again → 409
POST   /api/admin/erasures                  {subject: email, dry_run?} → {erased, kept: [{ref, until}]}
GET    /api/admin/settings                  → {settings, missing, mail, updated_at, updated_by}
PUT    /api/admin/settings                  any of the fields; a new version, never an overwrite
```

The admin order, product and withdrawal lists page with `?limit=&offset=`: 50 rows by
default, at most 200 (`422` beyond, or for a negative or fractional value);
`total` counts every row the filters match, ties sort by id, and an order
page's totals come from its lines loaded in one query
(`test/pagination.test.ts`). The public catalogue and the category lists
come whole — they are the shop's assortment, which the shop window shows
grouped by category, not a record that grows with every sale.

**Erasing a buyer** (GDPR Art. 17; `server/erase.ts`, `test/erase.test.ts`) takes
name, email, address, company and VAT ID off every order under one email
address and off the withdrawals belonging to it; number, lines and amounts
stay. A running order stays whole; one cancelled before it was confirmed or
paid goes at once; every other one after its retention period
(`server/retention.ts`: DE 8 years, AT 7, else 10, by the seller's VAT ID).

Validation failures return `422` with `{error, details: [{field,
message}]}`; stock shortages additionally carry `items: [{product_id,
sku, name, requested, available}]`; state conflicts return `409`.

## Scripts

| Script            | What it does                                            |
| ----------------- | ------------------------------------------------------- |
| `npm run dev:api` | API with reload (tsx watch)                             |
| `npm run dev:web` | Vite dev server with `/api` proxy                       |
| `npm run seed`    | Create/seed the SQLite database (skips non-empty DBs)   |
| `npm run build`   | Type-check (client + server) and build both to `dist/`  |
| `npm start`       | Run the production server (serves API + built client)   |
| `npm test`        | Invariant + API tests (Vitest, in-memory SQLite)        |

**Updating** needs no step of its own: a database from an older release is
brought to the current schema when it is opened (`server/migrate.ts`), in one
transaction. Orders paid before the shop recorded who said so read `unknown`.
A database written by a newer version is refused rather than cut down
(`test/migrate.test.ts`).

The tests prove the properties that matter: price-snapshot invariance
(reprice after checkout, order unchanged), atomic no-oversell
(multi-line partial failure leaves stock and orders untouched), stock
restore on cancel + 409 on cancelling shipped, mixed-VAT totals and
rounding against the one shared money function, guest lookup with a
valid token vs. indistinguishable 404s for wrong/missing tokens, cart
stock validation (incl. cumulative adds and tampered cookies), strict
one-step status transitions (delivered before shipped → 422), and 401
on every admin route without a session.

## Deploy notes

The shop face is *public* — put the whole app behind TLS.

- Any box with Node 22.13+ works: `npm ci && npm run build && npm start`
  under systemd, Docker, or a PaaS that allows a persistent disk (the
  SQLite file must survive restarts — mount a volume for
  `DATABASE_PATH`).
- Set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
  (`openssl rand -hex 32`) and `COOKIE_SECURE=true`, and terminate TLS
  in front (Caddy/nginx). The admin is only protected by that login —
  consider additionally restricting `/api/admin` and `/admin` by IP or
  VPN at the proxy.
- Not a fit for serverless platforms: SQLite wants a persistent
  filesystem.

## Notifications and the inbox

What waits for one person here (`GET /api/inbox`, the shells' badge and
"Waiting for you") and who is told what through PS-03 — the module's rules in
[`server/inbox-rules.ts`](./server/inbox-rules.ts), pinned by
`test/inbox-rules.test.ts`: placed orders wait for, and every new order is told now and through quiet hours to, the addresses in `ORDER_NOTIFY_RECIPIENTS`. Counted from the rows on every request,
A withdrawal waits for and is told to the same people, but not at night. Told
once per occasion (docs/NOTIFICATIONS-PLAN.md). Without `NOTIFICATION_URL`
nothing is sent.

## Out of scope

Kept out deliberately to stay a 5–6 week module. If you need any of
these, that's commissioned work — exactly the kind 0815software does:

- **Card fields** — the customer pays on the provider's page (PS-08), never in
  a form of this shop.
- **Refunds by item** — a refund is an amount; which goods it is for goes into
  the reference. After a withdrawal the standard delivery costs go back too
  (§ 357 Abs. 2 BGB, § 14 Abs. 1 FAGG).
- **Legal advice** — see "Whom the shop sells to": the texts are the seller's.
- **Customer accounts** — guests are identified by the signed cart
  cookie and order-lookup link only. Accounts, order history and saved
  addresses are MOD-01 territory.
- **Shipping notifications** — the shop mails the confirmation and the
  withdrawal receipt; "your parcel is on its way" is not sent.
- **Shipping logic** — no carriers, rates by weight or country, or tracking
  numbers; shipping is a free-text address, a status and one flat amount.
- **Returns and partial shipments** — cancellation of unshipped orders only.
  Goods coming back after "shipped" are booked in by hand (stock adjustment);
  the refund is recorded on the order.
- **Discounts, vouchers, tax zones, multi-currency** — EUR only,
  Austrian (0/4.9/10/13/20) or German (0/7/19) VAT rates by the VAT id in the
  shop settings, one price per product. No other country's rates (OSS).
- **Multi-warehouse stock** — one integer per product. Real inventory
  across locations is MOD-03.
- **SEO / SSR** — the shop is a client-rendered SPA served by Express.
  Pre-rendering is out of scope.

## Platform integration (optional)

mod-07 consumes [PS-08 Payments](../../platform/ps-08-payments) through the
shared [`@0815software/platform-clients`](../../platform/clients) package. When
`PAYMENTS_URL` (+ `PLATFORM_SERVICE_TOKEN`) is set, buyers can pay online;
otherwise the module runs standalone and nothing below runs. A payments outage
never fails a placed order. See `server/platform.ts` and
`server/online-payments.ts`:

- **On record before it is started.** The intent is created, saved in
  `order_payments`, and only then started: an answer that got lost on the way
  is still followed up. Asking to pay again hands out the open payment page;
  a new intent begins only after one failed or was called off.
- **A payment that settles later still marks the order paid.** The intent is
  re-read from PS-08 every minute and whenever
  the order is looked up (guest or admin); once PS-08 says it succeeded the
  order is paid, `paid_by` `customer`. Failed and cancelled intents mark
  nothing. A PS-08 outage during a poll fails no read; it is asked again.
- **One intent pays one order once:** `orders.payment_ref` is UNIQUE and a
  paid order refuses a second payment, however many polls see the success.
- **Money an order can no longer take is parked**, not applied: an order
  cancelled while PS-08 was settling keeps the row's `problem` for a person
  to refund (`…/payments/:publicId/refund`).
- **Refunds follow the money.** The person who asked is written down before
  PS-08 is asked; the refund is recorded under their name once PS-08 says it is
  through. Payments are watched for 400 days, so one given back in the
  provider's dashboard is noticed too (recorded as `refund in PS-08`).

With `AUDIT_URL` set, every admin write — product create/update/stock/
delete, category create/update/delete, order status, cancel, mark-paid,
refunds, handled withdrawals and shop settings — is recorded on **PS-07 Audit Log** under the admin's username (the shop has
one staff login, so that is the person). Best-effort: an audit outage never
fails the write, and a refused write records nothing.

With `NOTIFICATION_URL` set, PS-03 delivers the customers' mails (above) and
tells the shop's staff about orders and withdrawals.

Pinned by `test/platform.test.ts`.

## License

AGPL-3.0-or-later © 0815software — see [LICENSE](LICENSE).

`GET /api/subject-export`, for the operator's token alone, answers what this module
holds about one person ([`docs/SUBJECT-EXPORT.md`](../../docs/SUBJECT-EXPORT.md)); the
rule for each table is in `server/subject-rows.ts`.

## The shell contract — appearing on a dashboard

`GET /api/summary`, for the modules `PEER_CALLERS` lists, is how this module
puts figures on a [MOD-15 Workspace](../mod-15-workspace) board. With no token
configured the endpoint is closed, which is the standalone default.

This module is **not embeddable and reads no `SHELL_ORIGIN`**: its end users
are not staff, so a staff shell has no principal to sign in as
([`docs/PLATFORM-READINESS.md`](../../docs/PLATFORM-READINESS.md), item C1). A
board shows its figures and opens it in a new tab, where this module's own
login and access rules apply as usual. See
[`docs/SHELL-CONTRACT.md`](../../docs/SHELL-CONTRACT.md).

This one does carry rows, unlike the other two domain-user modules: a shop's
orders are already visible to whoever runs the shop, and there is no per-user
access rule here for a shell to bypass.
