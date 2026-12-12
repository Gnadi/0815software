# Platform Services

Shared backend services that provide reusable capabilities to the
[Business Modules](../modules/README.md). A Platform Service does one
cross-cutting job well — identity, automation, notifications, AI,
integrations — and exposes it over an API so that every module consumes
the same implementation instead of rebuilding it.

**This directory contains Platform Services only.** It holds no
customer-facing applications; those live in [`../modules`](../modules).
The two catalogs are independent.

## Architecture rules

- A **Business Module** may depend on one or more Platform Services.
- A **Platform Service** never depends on a Business Module.
- Platform Services may depend on each other and on shared infrastructure.
- Modules talk to services over APIs — never by reaching into a service's
  internals or database.

```
Business Modules  →  Platform Services  →  Infrastructure
```

## Services

All services are implemented as **backend-only** packages: an Express 5
+ better-sqlite3 API with Vitest/Supertest tests, matching the module server
idiom (Node built-in crypto only, no auth/ORM libraries). Each is
self-contained — install and run it independently. Modules talk to them
through the shared [`clients`](./clients) package.

| #     | Service          | Purpose                                   | API port | Status    |
| ----- | ---------------- | ----------------------------------------- | -------- | --------- |
| PS-01 | Identity         | Shared authentication and authorization   | 4001     | Available |
| PS-02 | Workflow Engine  | Automation engine for all modules         | 4002     | Available |
| PS-03 | Notification Hub | Centralized notification delivery         | 4003     | Available |
| PS-04 | AI Platform      | Shared AI capabilities                    | 4004     | Available |
| PS-05 | Integration Hub  | Centralized third-party integrations      | 4005     | Available |
| PS-06 | File Storage     | Shared object/blob storage                | 4006     | Available |
| PS-07 | Audit Log        | Tamper-evident activity trail             | 4007     | Available |
| PS-08 | Payments         | Payment intents, refunds, reconciliation  | 4008     | Available |
| PS-09 | Search           | Cross-entity keyword & faceted search     | 4009     | Available |
| PS-10 | Number           | Gapless sequence numbers per scope        | 4010     | Available |
| PS-11 | Customers        | Party master data: customers and suppliers | 4011     | Available |
| PS-12 | Banking          | EBICS 3.0 bank transport for ISO 20022 files | 4012   | Available |
| PS-13 | Browser          | A visible, guarded browser for AI agents  | 4013     | Available |
| PS-14 | Local Models     | Open-weight AI models on the customer's own server | 4014 | Available (opt-in) |
| PS-15 | Document Reading | Supplier invoices read into fields        | 4015     | Available |

- [PS-01 · Identity](./ps-01-identity) — authentication, users, roles,
  permissions, OAuth (real OIDC flow + offline mock IdP), API keys,
  HMAC/JWT-style sessions, multi-tenancy.
- [PS-02 · Workflow Engine](./ps-02-workflow-engine) — workflows,
  triggers (event/schedule/webhook/manual), events, scheduling, webhooks, retries.
- [PS-03 · Notification Hub](./ps-03-notification-hub) — email, SMS, push,
  chat channels (Resend/Twilio/Slack/Teams/Discord adapters), templates, queues.
- [PS-04 · AI Platform](./ps-04-ai-platform) — chat, embeddings, RAG,
  prompt management, agents, image & speech; the admin's approved models in
  classes (small, medium, large), local models from PS-14 first, plus
  Anthropic, OpenAI, Gemini, Kimi and Ollama adapters and a deterministic mock.
  Reading into fields (`/api/extract`): text or a picture into the JSON form
  the caller gives — it knows no document of its own.
- [PS-05 · Integration Hub](./ps-05-integration-hub) — encrypted OAuth
  connections, REST/GraphQL proxy, inbound webhooks and sync jobs for third-party SaaS,
  and IMAP mailboxes read as parsed mail (TLS only, nothing marked read until acknowledged).
- [PS-06 · File Storage](./ps-06-file-storage) — tenant-scoped buckets,
  content-addressed objects, and HMAC-signed download URLs.
- [PS-07 · Audit Log](./ps-07-audit-log) — append-only, hash-chained
  activity trail with end-to-end integrity verification.
- [PS-08 · Payments](./ps-08-payments) — payment intents, refunds and a
  reconciled ledger; deterministic mock PSP plus an optional Stripe adapter.
- [PS-09 · Search](./ps-09-search) — cross-entity keyword & faceted search
  over SQLite FTS5 (lexical; complements PS-04's semantic RAG).
- [PS-10 · Number](./ps-10-number) — atomic, gapless sequence numbers per
  scope with formatting and period reset (invoice/order/offer numbering).
- [PS-11 · Customers](./ps-11-customers) — party master data: one answer to
  "who is this counterparty?" across every module. Customers and suppliers as
  separate kinds that never match each other, deterministic matching (reference,
  VAT id, email), per-module references as the migration path for module-local
  tables, merge-with-redirect for duplicates, and the stack owner's own `self`
  party as the single home for the seller identity.
- [PS-12 · Banking](./ps-12-banking) — EBICS 3.0 (H005) bank transport:
  subscriber key custody, the INI/HIA/HPB key exchange with a printable INI
  letter, and signed ISO 20022 uploads over the customer's own bank connection.
  Node built-in crypto only — the exclusive XML canonicaliser and the XML-DSig
  signature are implemented here rather than taken as dependencies. A
  connection carries no order until a human has confirmed the bank's key
  digests, and a payment file is submitted at most once. Downloads come back
  the other way — `camt.053` statements read into bookings a module can query
  by reference, amount or date, and `pain.002` status reports folded into the
  orders they are about, so a MOD-04 payment run settles itself on the bank's
  own word. Nothing in it has spoken to a real
  bank yet.
- [PS-13 · Browser](./ps-13-browser) — a real Chromium per agent run, driven
  through Playwright MCP, with the service's own DevTools connection for what
  the agent's tool must not control: every document checked against the
  admin's site rule (redirects included) and every other request kept off
  internal addresses, the live picture, and the person's input. The agent
  stops at sign-ins; only the run's person takes over, on the login list.
  Sending, downloading and paying wait for their yes. Remembered sign-ins
  pass through in memory only; PS-05 keeps them, encrypted.
- [PS-14 · Local Models](./ps-14-local-models) — AI on the customer's own
  server, for PS-04 only: a catalogue of Apache/MIT models pinned by digest
  and measured, a memory check before anything is loaded, one model in
  memory, a queue where a waiting person goes before a nightly agent run, and
  a call log without content. The engine (Ollama) runs in its own container
  on a network only PS-14 shares. Opt-in: `deploy/provision.mjs --local-model`.
- [PS-15 · Document Reading](./ps-15-document-reading) — a supplier invoice
  into fields: an e-invoice (XRechnung, ZUGFeRD, UBL, ebInterface) exactly, a
  printed PDF by its labels, a scan only through a vision model at PS-04 —
  and without one it refuses rather than invent an invoice. Keeps that a
  document was read and how, never what it said. Brings PS-04 into the stack
  when deployed; reads without a model when `AI_URL` is unset.

Modules consume these through the shared
[`@0815software/platform-clients`](./clients) package — one typed client per
service over the built-in `fetch`, with a `fetch` seam for offline tests.

## Quickstart

Each service runs on its own. From any service folder:

```sh
cd platform/ps-01-identity   # …or ps-02 … ps-07
npm install
npm run seed        # optional — the server also seeds an empty DB on boot
npm run dev:api     # API on its port (see the table above)
npm test            # Vitest + Supertest
```

## Identity seam

Each service validates its own admin/HMAC session and service token by
default (standalone mode). Setting `IDENTITY_URL` on any downstream service
activates the identity seam: a Bearer token that is **not** that service's
own admin token is then verified against PS-01's cross-service contract
(`POST /api/tokens/verify`), so a PS-01-issued end-user session is accepted
across services. Verification is delegated to PS-01 over HTTP — the services
do not need to share PS-01's token format, only its `tokens/verify` endpoint.
Leaving `IDENTITY_URL` unset keeps a service fully standalone.

Machine-to-machine calls (module → service) carry the caller's own token. Each
service reads `SERVICE_CALLERS` (`<caller>:<token>:<scope>,…`, space-separated;
`server/callers.ts`): an unknown token is 401, a known one without the route's
scope is 403, and the caller is recorded as `module:<id>`. Unset outside
production it admits the dev token with every scope; production refuses that,
short tokens and `*`. `deploy/provision.mjs` composes it from the registry's
`grants`. A PS-01-issued, scoped API key (`psk_…`) verified through the
identity seam works as well. A PS-01 principal needs the `platform:admin` permission to act
through the seam.

## Tenancy

Isolation is at the deployment boundary: **one platform stack per customer**
(own processes, databases, secrets). See
[`docs/DEPLOYMENT-MODEL.md`](../docs/DEPLOYMENT-MODEL.md). Services therefore
carry no cross-customer tenant scoping; PS-01's orgs and PS-09's `tenant`
column partition data *within* a customer's stack.
