# PS-08 · Payments

Take and reconcile money for the 0815software platform. Modules create payment
intents, capture and refund them, and read a reconciled ledger through one API
— never touching card data or a PSP SDK themselves.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto only).

## What it is

- **Payment intents** — `{reference, amount_minor, currency}` with an
  idempotency key. Amounts are **integer minor units** (cents), matching the
  modules. Status is **folded from an append-only event stream** at read time
  (the PS-02 idiom), so it never drifts:
  `requires_payment → processing → succeeded → (partially_)refunded`, plus
  `failed` / `canceled`.
- **Providers** — with `STRIPE_SECRET_KEY` set, **Stripe**: `confirm` opens a
  hosted Checkout Session (plain `fetch`, no SDK) and the intent carries
  `checkout_url`, the page the customer pays on — cards, wallets, direct debit,
  whatever is switched on in the Stripe dashboard; 3-D Secure is Stripe's job.
  Without a key, a deterministic, offline **mock PSP**: `confirm` moves an
  intent to `processing` and `POST /api/tick` settles it. **No money moves on
  the mock**, and it warns so at start-up in production. An intent stays with
  the provider it was made for; the mock is not available beside Stripe.
- **A page that ran out** (Stripe: after 24 h) takes the intent back to
  `requires_payment`; confirming again opens a new one. `cancel` closes a page
  nobody paid on, and is a `409` when the customer was quicker.
- **Refunds** — full or partial against a captured payment, validated against
  the refundable balance. The balance is claimed before the PSP is called, so
  two concurrent refunds can never exceed it, and an `idempotency_key` makes a
  retried request a no-op rather than a second refund.
- **Ledger** — append-only credits (on capture, and when a refund came back)
  and debits (on refund) per intent; `GET /api/ledger` is the reconciliation
  view.
- **Inbound webhooks** — `POST /api/webhooks/:provider` (`stripe`, `mock`); Stripe's
  own events (`checkout.session.completed`, `.async_payment_succeeded`,
  `.async_payment_failed`, `.expired`, `payment_intent.succeeded`,
  `refund.created|updated|failed`), matched by the `ref` in their metadata, and
  the mock's `payment.succeeded` / `payment.failed`. Both sign `t=<unix>,v1=<hex hmac("<t>.<body>")>` —
  Stripe in `Stripe-Signature`, its own scheme; the mock in `X-Signature` —
  each with **its own secret**: `WEBHOOK_SECRET_STRIPE` (the `whsec_…` Stripe
  issues) / `WEBHOOK_SECRET_MOCK`, else a key derived from `WEBHOOK_SECRET`:
  `printf 'webhook-secret:<provider>' | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET"`.
  A timestamp more than 5 minutes off is refused (403), and a signature
  already accepted is refused again (409). Only verified deliveries are
  stored (for 90 days); refusals are counted in `payments_webhooks_rejected`.
- **Works without webhooks.** `POST /api/tick` (and reading an intent) asks
  Stripe about everything still open, so a stack the internet cannot reach
  notices payments too, and a lost delivery heals itself. Only a refund made by
  hand in the Stripe dashboard needs the webhook.
- **No card data** is ever stored — only the caller's reference and the PSP's
  own id.

## Invariants

| Rule | Held by |
| --- | --- |
| One payment is one ledger credit, however many webhooks, ticks and reads report it. | `test/stripe.test.ts` "books the payment once" |
| A sum other than the one asked for is not booked. | "does not book a sum other than…" |
| **No answer is not a no.** A refund the provider did not answer stays pending, its amount spoken for, and is asked about — then asked again under the same key — until its fate is known. Only a clear refusal gives the balance back. | "keeps a refund whose answer was lost", "asks again, under the same key", "gives the balance back" |
| A start that was refused or not answered charged nobody: the intent can be started again. | "a start that goes wrong" |
| Nothing is erased: a refund that failed or came back is an event (and a credit) of its own. | "books a refund that came back" |
| Every field sent to Stripe exists in Stripe's published API document for the pinned version. | `test/fake-stripe.ts` against `test/fixtures/stripe-openapi-extract.json` |
| Starting a payment needs `intents:confirm`, also through `confirm: true` on create; a machine starts, calls off and refunds only what it created itself. | `test/scopes.test.ts` |

What the suites cannot show is Stripe itself: run
[P8-4](../../docs/TEST-PLAN-PLATFORM.md) with a test-mode key before the first
real customer.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Crypto  | Node built-in HMAC-SHA256 (webhooks)        |
| Tests   | Vitest + Supertest (offline, deterministic) |

Runtime dependencies: `express`, `better-sqlite3`. The Stripe adapter uses the
built-in `fetch`.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-08-payments
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4008
```

```sh
curl -s localhost:4008/api/health
# create + confirm an intent (service token), then settle it:
curl -s -X POST localhost:4008/api/intents \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"reference":"invoice:INV-1","amount_minor":12000,"currency":"EUR","confirm":true}'
curl -s -X POST localhost:4008/api/tick -H 'X-Service-Token: dev-service-token'
```

## API

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | public | Liveness. |
| `POST /api/login` · `POST /api/logout` | public | Admin session. |
| `POST /api/webhooks/:provider` | signature | Inbound PSP webhook (timestamped HMAC, per-provider secret), reconciled to the intent. 403 bad or stale signature, 404 unknown provider, 409 replay or an intent of a different provider than the path. |
| `POST /api/intents` | caller | Create an intent: `reference`, `amount_minor`, `currency`, `description?` (what the customer reads). `confirm:true` starts it at once and needs the `intents:confirm` grant. Idempotent on `idempotency_key`. |
| `GET /api/intents` · `GET /api/intents/:id` | caller | List / read (folded status, events, ledger). The list is paged, newest first — `?limit=` (default 50, max 200), `?offset=` — and answers `{ intents, total, limit, offset }`. |
| `POST /api/intents/:id/confirm` | caller | Start the payment: `{return_url, cancel_url?}` — where the customer comes back to (default `CHECKOUT_RETURN_URL`). The answer carries `checkout_url`. `502` when the provider refused or did not answer; nothing was charged. |
| `POST /api/intents/:id/cancel` | caller | Call off a payment nobody has made. `409` once it has been made or is on its way. |
| `POST /api/intents/:id/refund` | caller | Refund full or `{amount_minor}` partial; idempotent on `{idempotency_key}`. `202` with `amount_refund_pending_minor` while the outcome is not known, `502` when the provider refused. |
| `GET /api/ledger` | caller | The reconciliation ledger, paged like intents: `{ ledger, total, limit, offset }`. |
| `POST /api/tick` | caller | Settle processing mock intents, and ask Stripe about open payments and refunds: `{settled, asked}`. |

A **caller** is the admin session or a module presenting `X-Service-Token`.

## Consumed by

Business Modules, over this API — Storefront checkout, Invoice & Billing
(pay-an-invoice + reconciliation), Subsidies disbursements, Offers deposits.
Payments depends on no Business Module. Set `IDENTITY_URL` (see
[`.env.example`](./.env.example)) to verify end-user callers against PS-01's
`POST /api/tokens/verify`; unset, the service runs standalone on its own
admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
