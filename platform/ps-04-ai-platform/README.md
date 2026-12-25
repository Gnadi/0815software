# PS-04 · AI Platform

Shared AI capabilities for the 0815software platform. Modules call one API
for chat, embeddings, retrieval and prompt management rather than each
wiring up its own model providers and prompt plumbing.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-in crypto
only).

## What it is

- **Model connections and approved models** — see
  [below](#model-connections-and-approved-models): the admin connects vendors
  and approves models with a price, a budget and whether they may see
  personal data; callers name an approved model, get tool calls and checked
  structured answers in one shape, and never a silent mock.
- **Provider abstraction** with a deterministic, built-in **mock** provider
  as the default — zero external calls, so chat, embeddings and RAG are
  reproducible offline and in CI. Real vendor adapters (a single `fetch`
  each, no SDKs) activate only when configured and requested by name:
  **Anthropic**, **OpenAI**, **Google Gemini**, **Kimi** (Moonshot AI,
  OpenAI-compatible), and **Ollama** — the open-source option that runs
  open-weight models (Llama, Mistral, Gemma, …) locally with no API key. An
  unconfigured vendor falls back to the mock.
- **Chat completions** logged to an append-only call log; idempotency keys
  dedupe repeated calls.
- **Embeddings** produced by a deterministic local model, cached by
  `(model, input_hash)` so repeat inputs never recompute.
- **RAG**: ingest documents into a collection and search them by cosine
  similarity.
- **Prompt management**: versioned prompt templates with `{{variable}}`
  interpolation and an active-version pointer.
- **Reading into fields** (`POST /api/extract`): a text or a picture in,
  the fields the caller's JSON Schema names out — by a class of models or a
  vendor by name, the text never in the log. PS-04 knows no document type:
  supplier invoices are PS-15 Document Reading's, which asks this only for
  what a model must read. See [Reading into fields](#reading-into-fields).
- **Agents, image generation and speech** run on a deterministic offline
  mock by default (an agent is a bounded tool-less loop over the chat
  provider; images are placeholder SVG data URIs; transcription echoes a
  reference), with optional real OpenAI adapters when a key is configured.

## Stack

| Layer   | Choice                                      |
| ------- | ------------------------------------------- |
| API     | Node 22.13+ · Express 5 · TypeScript (strict)  |
| Storage | better-sqlite3 (single file, zero services) |
| Tests   | Vitest + Supertest (offline, deterministic) |

Runtime dependencies: `express`, `better-sqlite3`. The Anthropic adapter
uses the built-in `fetch`.

## Quickstart

Requires Node 22.13+.

```sh
cd platform/ps-04-ai-platform
npm install
npm run seed        # optional — in development the server also seeds an empty DB on boot;
                    # production loads example data only with DEMO_DATA=true
npm run dev:api     # API on http://localhost:4004
```

```sh
curl -s localhost:4004/api/health
# chat (service token) — deterministic mock reply:
curl -s -X POST localhost:4004/api/chat/completions \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hello"}]}'
# retrieval over the seeded handbook collection:
curl -s -X POST localhost:4004/api/rag/search \
  -H 'X-Service-Token: dev-service-token' -H 'Content-Type: application/json' \
  -d '{"collection":"handbook","query":"what are platform services","k":2}'
```

Configure a vendor (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
`KIMI_API_KEY`, or `OLLAMA_BASE_URL`) and send
`{"provider":"anthropic"|"openai"|"gemini"|"kimi"|"ollama", ...}` to use a
real model — see [`.env.example`](./.env.example). Production build:
`npm run build && npm start`.

**What was said does not stay.** The call log keeps who asked which model,
tokens and cost; the text of question and answer is blanked after
`COMPLETIONS_RETENTION_DAYS` (default 90, 1–3650), and agent transcripts and
cached embeddings with it. A caller that keeps its own record sends
`keep_content: false`: the text is gone after an hour, which only serves a
request repeated with the same `idempotency_key` (later such a repeat is a
409). RAG documents are the caller's collection and stay until deleted.
Pinned by `test/retention.test.ts`.

**Personal data goes only where it may.** A call says `personal_data`; one
that offers tools and does not say is taken as yes. An approved model without
that approval is refused by id and passed over by class; the former call by
`provider` name then answers only from the demo or the company's own Ollama.

**A local model needs time.** One vendor call may take
`PROVIDER_TIMEOUT_SECONDS` (default 120, 5–3600); a call over it is a 502
that says so. A cloud model answers in seconds, but a 7B model on a few CPU
cores needs a minute or two for one report — raise it to 300 or more there.
The routes that wait on a model (chat, embeddings, agents, images, speech,
extraction) keep their connection open for as long as their vendor calls
may take; every other route keeps `REQUEST_TIMEOUT_MS` (30 s), which closes a
client that stops sending. Callers have limits of their own: MOD-18 waits
`AI_TIMEOUT_SECONDS`.

## API

Call endpoints accept an admin session **or** a caller's own token from
`SERVICE_CALLERS` granted that endpoint's scope (`chat`, `embeddings`, `rag`,
`agents`, `extract`, …; 401 unknown token, 403 not granted).
Prompt management requires the admin session. Errors are `{ error, details? }`.

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/health` | none | Liveness. |
| `POST /api/login` · `POST /api/logout` | none | Admin session. |
| `POST /api/chat/completions` | caller | `{messages\|prompt_key, variables?, provider?, model?}` → `{text, usage, provider}`. |
| `GET /api/tiers` · `GET /api/usage` | caller · admin | Model classes and their order; usage per module (see *Models on the customer's own server*). |
| `GET /api/export` | caller or admin | `?subject=` → everything held about one person (GDPR Art. 15). Searched for in kept questions, answers and knowledge texts. Scope `export`: the operator's token, `deploy/export-subject.mjs`. |
| `POST /api/embeddings` | caller | `{input}` → cached deterministic vectors. |
| `GET /api/prompts`, `GET /api/prompts/:key` | caller | Prompts + version details. |
| `POST /api/prompts` | admin | Create a prompt (v1). |
| `POST /api/prompts/:key/versions` | admin | Append a version. |
| `PUT /api/prompts/:key/active` | admin | Set the active version. |
| `POST /api/prompts/:key/render` | caller | Render the active template. |
| `GET /api/completions`, `GET /api/completions/:id` | caller | Call log, newest first. The list is paged — `?limit=` (default 50, max 200), `?offset=` — and answers `{ completions, total, limit, offset }`. Prompts stay whole: configuration, not a growing record. The text of a call goes after `COMPLETIONS_RETENTION_DAYS`; model, tokens, cost and caller stay. |
| `DELETE /api/completions/:id` | caller | Blank one call's text now. |
| `POST /api/rag/documents` | caller | Ingest + embed a document. |
| `POST /api/rag/search` | caller | Top-k cosine search. |
| `DELETE /api/rag/documents/:id`, `DELETE /api/rag/collections/:collection` | caller | Take one document or a whole collection out, with its cached embeddings. |
| `POST /api/extract` | caller (`extract`) | `{instructions, schema, text\|content_base64+content_type, tier\|provider, personal_data?}` → `{data, provider, model, routing?}`. Saves nothing; the text never in the log. |
| `POST /api/agents/run` | caller | Bounded agent loop over the chat provider; `{goal, prompt_key?, max_steps?}`. |
| `POST /api/images/generate` | caller | `{prompt}` → image (mock SVG data URI, or OpenAI when keyed). |
| `POST /api/speech/transcribe` | caller | `{audio_ref}` → transcript (mock, or OpenAI when keyed). |

## Model connections and approved models

Which models the company uses is the admin's decision, made here once and
used by every caller (MOD-18's agents first). Built in `server/models.ts`.

- **A connection** is a vendor with its key: `anthropic`, `openai`,
  `gemini`, `ollama`, or `openai-compatible` (a base URL and, usually, a key —
  Mistral, Kimi, Groq, OpenRouter, Azure OpenAI, IONOS/StackIT, LM Studio,
  vLLM… a new vendor needs a connection, not code). `mock` only when named,
  for demos and tests. The key is stored **AES-256-GCM encrypted** under
  `AI_ENCRYPTION_KEY` and never returned — only "set, ends with …4f2a".
  A chat subscription (ChatGPT Plus, Claude Pro) is not an API key and
  cannot be used.
- **The old variables keep working.** At start each configured
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OLLAMA_BASE_URL`,
  `KIMI_API_KEY` becomes a connection (`source: "env"`) whose key stays in
  the environment; it is changed there, and can be disabled here. Requests
  that name a `provider` behave exactly as before.
- **An approved model** is what callers may use: label, whether it takes
  tools or images, context length, **price per million tokens in cents**
  (entered by hand — no vendor API states it reliably; local = 0), a
  **monthly budget**, and whether it **may receive personal data**. Callers
  see only approved models on a usable connection (`GET /api/models`).
- **A call names an approved model and never falls back.** `POST
  /api/chat/completions` with `model_id`: a vendor that fails is a **502**
  with its reason; a withdrawn model, a disabled connection, a spent budget
  or personal data sent to a model not approved for it is a **409**. A
  mock answer to a request for Claude is impossible on this path.
- **Tools, normalized.** `tools` (name, description, JSON Schema) go to every
  vendor in its own format; `tool_calls` come back in one shape — `{ id,
  name, arguments }` — with `stop_reason: "tool_calls"`. The loop runs in
  the caller: only it knows which actions the person may run, and PS-04
  never calls a module. Tool results go back as `{ role: "tool",
  tool_call_id, content }`.
- **Structured answers.** `response_schema` (a JSON Schema subset: types,
  properties, required, `additionalProperties: false`, items, enum, bounds;
  no `$ref`) — the answer comes back parsed as `json` after PS-04 checked it.
  An answer outside the schema is a 502 with what was wrong, not an object
  the caller trusts. Claude gets the schema as `output_config.format`, without
  the bounds that API refuses; PS-04 checks those itself.
- **An answer that did not finish says so.** `stop_reason` is `end` or
  `tool_calls` only for a finished answer. `length`: cut off at the limit, the
  text is a part. `refused`: the model or its vendor's filter stopped it.
  Neither carries tool calls — a truncated argument object still parses. With
  a `response_schema` both are a 502.
- **An `idempotency_key` answers one request.** The same key with another
  question, or from another caller or person, is a 409, not somebody else's
  stored answer.
- **What a model takes.** Claude models since Opus 4.7 refuse `temperature`,
  the newest also a forced tool: PS-04 leaves the first out and puts the
  second into the instructions. `POST /api/models/:id/test` asks one model for one small
  structured answer, so an admin sees a refusal before a colleague does.
- **Cost is derived.** Each call stores its tokens and its cost at the
  approved price in millionths of a cent; the month's spend is the sum of
  the log, never a running total. The budget is checked before the call —
  calls already in flight can overshoot it by their own cost.
- **Who changed what** is in the append-only `model_changes` (database
  triggers refuse an update or delete): the admin's name, or `ps-01:user:<id>`
  through the identity seam, and never a key.
- **Egress.** A base URL an admin types is checked like PS-05's targets: one
  resolving into a private range is refused unless its host is in
  `EGRESS_ALLOW_HOSTS` (an Ollama in the company network), and the
  connection is pinned to the vetted address. Env connections were set by
  the operator and go out as before.

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/models` | caller (`chat`) | Approved, usable models. |
| `GET /api/models/all` | admin | All, withdrawn ones too, with this month's spend. |
| `POST /api/models` · `PATCH /api/models/:id` | admin | Approve; change price, budget, personal data, `withdrawn`. |
| `POST /api/models/:id/test` | admin | One small structured answer → `{ok, error}`. |
| `GET /api/connections` · `POST` · `PATCH /api/connections/:id` | admin | Connect a vendor; rename, re-key, re-point, disable. |
| `GET /api/connections/:id/models` | admin | What the vendor offers, to approve from. |
| `GET /api/model-changes` | admin | The change log, paged. |
| `POST /api/chat/completions` with `model_id` | caller (`chat`) | `{model_id, messages, tools?, tool_choice?, response_schema?, personal_data?, keep_content?, actor?, idempotency_key?}` → `{text, tool_calls, stop_reason, json?, usage, cost_microcents}`. |

Pinned by `test/models.test.ts`: admin-only routes, encrypted keys, egress
refusals, env connections, the tool loop and answer schema on the mock, no
fallback, budget and pricing across a month boundary, schema refusals, and
the request and answer of every vendor in its own format.

### Models on the customer's own server (PS-14) and classes

The free path comes first: with `LOCAL_MODELS_URL` set, PS-14 is a
connection of kind **`local`** (`source: "env"`; it cannot be created by
hand). Built in `server/models.ts` (`syncLocalModels`, `runModelChat`).

- **Approved by themselves, never re-approved.** At start and every five
  minutes PS-04 asks PS-14 which catalogue models are ready and fit its
  memory, and approves each one it has not seen: price 0, personal data
  allowed (nothing leaves the server), its class from the catalogue, ordered
  before any vendor model of that class. A model the admin withdrew stays
  withdrawn. The change log names `ps-14-local-models`.
- **Classes** (`small`, `medium`, `large`): every approved model may belong
  to one, at a rank. A call with `tier` instead of `model_id` gets the
  first model of the class that fits the call — tools, personal data,
  budget — and falls back to the next **only when one is unreachable**
  (a vendor's 429 or 5xx, PS-14 busy or loading, a timeout). A refusal
  (budget spent, personal data, a bad request) is the answer, not a reason
  to try elsewhere. The answer says what happened: `routing: {tier,
  fallback_used, skipped: [{model_id, label, reason}]}`, and the call log
  keeps it.
  None fits: 409 with each model's reason; none reachable: 502.
  `model_id` still never falls back.
- **`priority`** (`interactive` default, `background`) goes to PS-14's
  queue: a person waiting goes before a scheduled agent run. Vendors ignore it.
- **`think`** per approved model: whether a model that can think first
  (Qwen 3.5) does. Off for every catalogue model — in the evaluation the
  thinking used the whole answer length and left the answer empty. Null
  leaves it to the model (a customer's own Ollama).
- **Budgets stay as they are**: a local model costs compute time, not
  money; `GET /api/usage` shows both per module.

| Method & path | Auth | Purpose |
| ------------- | ---- | ------- |
| `GET /api/tiers` | caller (`chat`) | Each class with its usable models, in the order they are tried. |
| `POST /api/chat/completions` with `tier` | caller (`chat`) | As with `model_id`, plus `priority?`; answers with `routing`. |
| `GET /api/usage?month=YYYY-MM` | admin | Calls, tokens and cost per module and model this month (derived from the log). |
| `POST /api/connections/local/sync` | admin | Ask PS-14 now instead of in five minutes. |

**Evaluation.** `npm run eval -- --tier small` (or `--model-id <n>`) runs
the ten tasks every catalogue model had to pass — tool choice over 19
module tools, a two-step lookup, declining what no tool covers, invoice
fields, ticket classification, a German reply — against a running PS-04,
scored by rules. Results go to `eval/results/` (not committed); what
matters goes into `docs/LOCAL-AI.md`.

Pinned by `test/local-models.test.ts`: the `local` connection and what it
sends PS-14, approval without re-approval, the class order, fallback only on
unreachable, refusals that do not fall back, routing in the log, usage.

## Reading into fields

A model reads a text, or a picture of a document, into the fields the
caller names as a JSON Schema — and nothing else. Which document it is, what
its fields mean and how they are checked belongs to the caller: supplier
invoices to [PS-15 Document Reading](../ps-15-document-reading), which reads
an e-invoice exactly and a printed PDF from its labels without asking any
model, and calls this only for what a model must read. Until PS-15 existed
that reading lived here, as `POST /api/extract/invoice`; it moved so this
service holds models and their rules, not the law of e-invoices.

| Sent | Read by |
| --- | --- |
| `text` with `tier` | the class's first model that fits — personal data (default), budget — the answer's shape forced by the schema, falling back only when a model is unreachable |
| `text` with `provider` | that vendor, if configured; the schema goes into its prompt |
| `content_base64` (PDF, PNG, JPEG, WebP, GIF) with `provider: "anthropic"` | the vision model, with `ANTHROPIC_API_KEY` |
| a picture with `tier`, or with any other provider | refused (422): the class models read text only, and an answer from instructions alone would be invented |

What it holds to:

- **No silent mock.** An unconfigured provider is a 422, not the mock's
  made-up fields; neither a class nor a provider named is a 422 too.
- **Personal data by default.** A document names people and bank accounts
  unless the caller says `personal_data: false`; a class model not approved
  for it is passed over (409 when none is left).
- **The text stays out of the log.** By class, the call log keeps tokens,
  cost and routing for the budget, never the text or the answer
  (`keepContent: false`); by provider nothing is logged here at all.
- **Parsed, never trusted.** `data` is the first JSON object in the answer,
  or `null`. The caller checks every field against its own rules.

Pinned by `test/local-models.test.ts` ("reading into fields by class").

## Consumed by

Business Modules, over this API. The AI Platform depends on no Business
Module. Set `IDENTITY_URL` (see [`.env.example`](./.env.example)) to verify
end-user callers against PS-01's `POST /api/tokens/verify`; unset, the
service runs standalone on its own admin/service-token.
Only administrators of the organization named in `IDENTITY_ORG` are admitted, and the service refuses to start with `IDENTITY_URL` alone: every organization's owner holds `platform:admin` — of their own.

## Tests

```sh
npm test
```

Covers deterministic mock chat (identical output, no network), prompt
versioning + render + active-pointer switch + missing-variable 422, the
embedding cache, deterministic RAG ranking, provider selection (Anthropic
only when keyed, mock otherwise), and the agents/images/speech capabilities.

## API contract

The full endpoint + auth surface is documented in [`openapi.yaml`](./openapi.yaml)
(OpenAPI 3.1). Request/response *shapes* are typed in
[`@0815software/platform-clients`](../clients) and pinned by `test/contract.test.ts`,
which boots this service and drives the real client over HTTP — so the client and
the service cannot drift apart unnoticed.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
