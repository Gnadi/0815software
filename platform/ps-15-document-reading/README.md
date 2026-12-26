# PS-15 · Document Reading

**Supplier invoices into fields, so nobody types them in.** An e-invoice
(XRechnung, ZUGFeRD, UBL, ebInterface) is read exactly, a printed PDF from
its labels, a scan only by a vision model — and without one the answer is a
refusal, never an invented invoice. The result is a proposal a person checks
and saves in the module; nothing is saved here.

Part of the [Platform Services catalog](../README.md). Backend service,
AGPL-licensed, self-contained (Express 5 + SQLite, Node built-ins only).

## What it is, and what it is not

Reading a document is mostly not AI. An e-invoice is structured data whose
meaning EN 16931 fixes; reading it is parsing, and a model could only make it
worse. A generated PDF says "Rechnungsnummer" next to the number. Only a
scan, or a layout the labels miss, needs a model — and that is the one step
this service hands to **PS-04 AI Platform** (`POST /api/extract`, scope
`extract`), which decides which model may read it: approvals, budget, the
personal-data rule, the call log without the text. PS-15 talks to no model
vendor and to no PS-14 itself.

Until this service existed the reading lived inside PS-04, as
`/api/extract/invoice`. It moved out so that PS-04 holds models and their
rules, and the law of e-invoices sits in a service of its own, tested against
the published examples — not in an AI platform.

Consumed by MOD-04 (bills). Expense receipts and MOD-06's delivery notes are
the next intended callers.

## How a document is read

The first route that applies wins, in order of trust:

| Document | Read by | Confidence |
| --- | --- | --- |
| E-invoice XML — CII (XRechnung, Factur-X), UBL 2.1 (XRechnung, PEPPOL), ebInterface | the EN 16931 elements (BT-1, BT-2, BT-9, BT-13, BT-27, BT-31, BT-84, BT-109…BT-115) | `exact` |
| ZUGFeRD / Factur-X PDF | the embedded XML, as above | `exact` |
| A generated PDF (text layer), or pasted text | labelled patterns — "Rechnungsnummer", "Fällig am", "Gesamtbetrag", "IBAN" … — offline and deterministic; or, when the caller names a class (`tier`) or a vendor (`provider`), a model through PS-04 | `found` / `derived` / `guess`, or `model` / `doubtful` |
| A scan or a photo (PNG, JPEG, WebP, GIF, a PDF without text) | a vision model through PS-04 only: `provider: "anthropic"` with its key configured there | `model` |

**Lines** come with the fields: description, the supplier's article number
(BT-155 — what a PO line's SKU is compared with), quantity and unit, unit
price, net, VAT rate. An e-invoice gives them exactly, a model gives them
when it read the document; the labelled-pattern reader does not guess a
table.

## Invariants

1. **No model is asked what an XML says.** An e-invoice, also one inside a
   PDF, is parsed even when the caller asked for a model. *Pinned by* "PS-04
   reads it; the answer is held to the same shapes and checks …"
   (`test/reading.test.ts`).
2. **The default never invents.** A scan without a model is a 422 that says
   what is needed; a model asked for with no PS-04 configured is a 422 too,
   never swapped for the labels. A field without a label next to it stays
   empty. *Pinned by* "without a model a scan is refused".
3. **The buyer is not the supplier.** The caller sends its own names, VAT
   IDs and IBANs (`own`); they are never taken as the supplier's, and a
   model is told who the recipient is. *Pinned by* "reads a typical Austrian
   invoice; never takes the buyer for the supplier".
4. **Checked, not trusted** — whoever read it. IBAN check digits (ISO 13616),
   net + tax = gross, prepaid amounts, lines that do not add up, a non-EUR
   currency, a credit note, a due date before the issue date: each a warning
   the person sees before saving. *Pinned by* "pasted text goes the same
   way …", "a model's lines are held to the same shapes …".
5. **That a document was read is kept — never what it said.** `readings`
   holds the document's SHA-256, the route, the syntax, who read it and which
   fields came out; never names, amounts or bank accounts. It is pruned after
   `READINGS_RETENTION_DAYS`. *Pinned by* "the log keeps that a document was
   read and how — never what it said".
6. **Published examples, not our own expectations.** The EN 16931 example
   pair (the same invoice in UBL and CII, from the European Commission's
   eInvoicing-EN16931 repository, EUPL 1.2) must read to identical fields,
   and MOD-04's schema-validated XRechnung, ebInterface and ZUGFeRD output
   must read back to what MOD-04 wrote. *Pinned by* "structured e-invoices
   are read exactly" (fixtures: `test/fixtures/README.md`).
7. **PS-04's refusal is passed on, its outage said.** A 409 or 422 from
   PS-04 reaches the module as it is; PS-04 unreachable, failing or
   refusing this service's own token is a 502 that names it. *Pinned by*
   "the call to PS-04".
8. **A model that read a text is held to that text.** An amount, IBAN or
   invoice number that is nowhere on the document is left empty; one the
   label next to it contradicts is kept, marked `doubtful` and warned about.
   A scan has no text to compare with: there every field is `model`.
   *Pinned by* "a model that read a text is held to it" (`test/reading.test.ts`).

## API

Errors are `{ error, details? }`. A module calls with its own token from
`SERVICE_CALLERS` (scope `read`; 401 unknown, 403 not granted); the admin
with a session.

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/health` · `GET /api/ready` · `GET /api/metrics` | none | Liveness, migrations applied, Prometheus text. |
| `POST /api/login` · `POST /api/logout` | none | Admin session. |
| `POST /api/read/invoice` | `read` · admin | `{content_base64\|text, content_type?, filename?, own?, tier?\|provider?}` → `{source, syntax, embedded, provider, model, routing?, fields, confidence, lines, warnings, document_sha256}`. Saves nothing. Up to 10 MB. |
| `GET /api/status` | `read` · admin | `{ai: {configured}}` — whether a model can be asked at all. |
| `GET /api/readings` | admin | The record of readings, newest first, paged (`limit`, `offset`). |

`provider` is `none` when no model was asked; otherwise what PS-04 said — a
vendor by name, or for a class the model's connection kind (`local` for
PS-14), with `routing`.

## Configuration

See [`.env.example`](./.env.example). `AI_URL` and `PLATFORM_SERVICE_TOKEN`
connect PS-04 (unset: e-invoices and labelled text only). `AI_TIMEOUT_SECONDS`
(default 120) bounds the wait on it; with models on the customer's own server
`deploy/provision.mjs` sets 660, above PS-04's own 600, because a model
loading from disk on a CPU takes minutes before its first word.

## Language

The warnings beside a read invoice are in the company's language,
`DEFAULT_LANGUAGE` (`en`, `de`; an unknown code refuses to start), with its
number and date format; errors stay English. Texts: `shared/locales/`, held
complete by `test/i18n.test.ts` ([`docs/LANGUAGES.md`](../../docs/LANGUAGES.md)).

## Dependencies

No runtime dependency beyond `express` and `better-sqlite3`:

- The XML reader (`server/xml.ts`) skips DTDs instead of expanding entities,
  so an entity bomb reads as text.
- **A document takes time in proportion to its size.** Readers go through it
  once (`test/hostile-input.test.ts`); five seconds is the end in any case,
  answered with 422.
- The PDF reader (`server/pdf-read.ts`) inflates streams with `node:zlib`
  and reads literal-string text shown in single-byte fonts. Composite fonts
  without a usable map yield no text, and the PDF goes the vision route or
  is refused.

## Out of scope

- **Saving anything** — the bill, the creditor and who checked it belong to
  the module.
- **Other document types** until a module needs one: a delivery note or a
  receipt gets its own route and its own fields, not a generic "document".
- **OCR of its own** — a scan is a vision model's, through PS-04.
- **Sending a document to a vendor directly** — every model call goes through
  PS-04, so its approvals and budget hold for this too.

## License

AGPL-3.0-or-later © 2026 0815software — see [LICENSE](LICENSE).
