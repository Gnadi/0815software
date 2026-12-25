# PS-14 · Local Models

**AI on the customer's own server.** PS-14 runs open-weight models with a
licence every customer may use for anything, so a business can use the AI
features of 0815 without a vendor account, without a cost per request, and
without any text leaving the building. Measurements, model choice and what
each module asks of a model: [`docs/LOCAL-AI.md`](../../docs/LOCAL-AI.md).

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite). The models run in an
**engine** container beside it (Ollama, pinned — see *Dependencies*).

## What it is, and what it is not

PS-14 is **not** an AI platform of its own: PS-04 stays the one door every
module uses, with its approvals, budgets, personal-data rule and call log.
PS-14 is what PS-04 calls for the connection kind `local`, the way it calls
a vendor's API for the others. It answers PS-04 only (scope `chat`); no
module calls it, and none needs to know it exists.

What PS-14 adds to a bare engine is what a shared server needs:

- **A catalogue** (`server/catalog.ts`): the only models it downloads or
  loads, each pinned by digest, each with its measured memory need, context
  length and evaluation result.
- **A memory check**: a model whose measured need exceeds what the engine
  may use is marked `too_big` and refused — before the download, not when
  the kernel kills the engine mid-answer.
- **One model at a time in memory**: before loading another, PS-14 unloads
  what would not fit beside it.
- **A queue with two lanes**: a person waiting (`interactive`, the default)
  goes before a scheduled agent run (`background`); within a lane first come,
  first served. One module cannot fill the queue (429 per caller).
- **The catalogue's settings, not the caller's**: context length, thinking
  off, how long a model stays loaded. Tools are sent in one order with
  sorted keys, so the engine can reuse the computed prefix of the previous
  question — measured: 41.7 s for the first call with 19 tools, 19–20 s for
  the following ones with the tools in another order.
- **A structured answer by force**: a JSON Schema from the caller goes to
  the engine as its output format, so a small model cannot answer in prose.

## Invariants

1. **Only catalogue models, only the measured weights.** A model outside the
   catalogue is refused (404); a download whose digest differs from the pin
   is removed again instead of run (`wrong_digest`). *Pinned by*
   `test/catalog.test.ts` and “keeps a download only when it is the pinned
   version” in `test/api.test.ts`.
2. **Every catalogue model may be used by every customer for anything.**
   Apache 2.0 or MIT, read on the model card and linked from the entry —
   not “open weights” in general. *Pinned by* “holds only models every
   customer may run for any purpose”.
3. **Never more in memory than the engine may hold.** `too_big` models are
   refused (409) for install and for answers; a model is loaded only after
   the others that would not fit beside it are unloaded. *Pinned by* “marks a
   model too big…”, “unloads what is loaded when the next model would not fit
   beside it — and only then”.
4. **Nothing of a conversation is stored.** The call log (`calls`) holds who
   asked (PS-04, and the module it called for), the model, tokens, queue
   and compute time, the outcome — never a message, a tool or an answer. It
   is pruned after `LOCAL_MODELS_RETENTION_DAYS` (default 90). *Pinned by*
   “keeps who asked, how long it took and how many tokens — never what was
   said”.
5. **A person goes first.** An `interactive` call waiting is served before
   any `background` call. *Pinned by* `test/queue.test.ts` and “lets a person
   go before a waiting nightly run”.
6. **Who installed and removed what is append-only.** `model_events` refuses
   updates and deletes (triggers). The state of a model is never stored: it
   is read from the engine on every request. *Pinned by* “records who
   installed and removed what, and the record cannot be changed”.
7. **The engine down is said, not hidden.** An unreachable engine is a 503
   (and `/api/status` says why), never “no models installed”; an engine
   error is a 502 with the engine's message. *Pinned by* “says the engine is
   down instead of claiming nothing is installed”, “says why the engine
   failed”.
8. **A conversation too long for the model is refused** (422) instead of the
   engine silently cutting its beginning — the system prompt and the
   question would be the first to go. *Pinned by* “refuses a conversation
   too long for the model…”.

## API

| Method & path | Who | Purpose |
| ------------- | --- | ------- |
| `GET /api/health` · `/api/ready` · `/api/metrics` | anyone | Liveness, readiness (database), Prometheus gauges `ps14_running`, `ps14_waiting_interactive`, `ps14_waiting_background`, `ps14_max_waiting`. |
| `POST /api/login` · `/api/logout` | admin | The local admin session (or, with `IDENTITY_URL`, a PS-01 session of an administrator of the organization `IDENTITY_ORG`). |
| `GET /api/models` | admin · `chat` | The catalogue with each model's state: `missing`, `downloading` (with progress), `ready`, `wrong_digest`, `failed`; `too_big`, `loaded`, `default`. |
| `GET /api/status` | admin · `chat` | Engine reachable and version, memory, GPU, what is loaded, the queue, tokens per second per model (derived from the log). |
| `POST /api/models/:id/install` | admin | Download and check against the pin; 202 while it runs. |
| `DELETE /api/models/:id` | admin | Remove the weights from the engine. |
| `GET /api/model-events` | admin | Who installed and removed what. |
| `GET /api/usage?month=YYYY-MM` | admin | Calls, tokens, compute and queue time per module and model. |
| `POST /api/chat` | `chat` | The engine's chat request — `{model, messages, tools?, format?, options?}` — answered in the engine's shape. Headers: `X-Priority: interactive\|background`, `X-On-Behalf-Of: <module>`. The answer carries `X-Queue-Wait-Ms`. |

Errors: `{ error, details? }`; 422 validation or too long, 401/403, 404 not
in the catalogue, 409 not installed / downloading / wrong weights / too big,
429 queue full (for this caller or overall), 499 caller went away while
waiting, 502 engine error, 503 engine unreachable, 504 engine timeout.

## Configuration

See [`.env.example`](./.env.example). In a stack, `deploy/provision.mjs
--local-model <id>` sets everything: the engine's address, the model,
`LOCAL_MODELS_MEMORY_MB` equal to the engine container's memory ceiling, the
GPU switch, the first-start download; and PS-04's `LOCAL_MODELS_URL` and a
`PROVIDER_TIMEOUT_SECONDS` of 600, because a model loading from disk on a CPU
takes minutes before its first word.

PS-14 refuses to start when `LOCAL_MODEL` is not in the catalogue or needs
more memory than `LOCAL_MODELS_MEMORY_MB`.

## Updating a model

A new model, or a new version of one, enters the catalogue only after the
evaluation (`npm run eval` in PS-04, against the reference server) and with
its digest pinned. Raising the engine image (`deploy/local-models.mjs`)
means running the evaluation again: a newer engine can quantise or apply a
chat template differently. The numbers go into `docs/LOCAL-AI.md` with the
date.

## Dependencies

No runtime dependency beyond `express` and `better-sqlite3`. The models run
in **Ollama** (MIT), as a container image of its own (`ollama/ollama`,
pinned in `deploy/local-models.mjs`), not as a package of this service:

- It is a native program with its own builds for CPU and each GPU vendor; no
  npm package could carry it, and a binary downloaded at start would be code
  nobody pinned.
- In its own container its memory ceiling is a fence the kernel enforces,
  and its API — which has no authentication — sits on a network only PS-14
  shares (`local-ai`), unreachable from the modules and the other services.
- PS-14 speaks Ollama's documented HTTP API (`/api/chat`, `/api/tags`,
  `/api/pull`, `/api/ps`, `/api/delete`) through `server/engine.ts`; another
  engine with the same capabilities would replace that one file.

## Out of scope

- **Streaming answers** — PS-04 does not stream to its callers yet either.
- **More than one model in memory, or answers in parallel** — on the target
  servers (no GPU, 16–32 GB) both cost more than they gain; the queue orders
  the callers instead.
- **Fine-tuning, embeddings, image or speech models.**
- **Models outside the catalogue** — not even by the admin: a model nobody
  measured is a model nobody knows to be fit, or legal, for the purpose.
- **Fallback to a cloud vendor** — PS-04 decides which models a class holds,
  and only the admin puts a cloud model there.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
