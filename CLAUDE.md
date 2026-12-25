# CLAUDE.md

Guidance for coding agents (and humans) working in this repository. Read it
before changing anything; the root [README](./README.md) has the full picture.

## What this is

Standard business software, licensed AGPL-3.0-or-later. Two independent catalogues:

- `modules/` — **Business Modules** (`mod-NN-<slug>`): complete applications.
- `platform/` — **Platform Services** (`ps-NN-<name>`): shared backend
  capabilities, plus `platform/clients` (typed clients, one per service).

Dependencies point one way only: **modules → services → infrastructure**. A
service never depends on, imports from or names a module. A module talks to a
service over HTTP through `@0815software/platform-clients`, never by reaching
into its code or database.

## Rules that are not negotiable

1. **Every package installs, runs and tests on its own.** No root workspace,
   no shared `node_modules`. Platform integration is **opt-in and best-effort**:
   with the `*_URL` env vars unset a module makes no outbound call, and a
   service outage never fails the local operation.
2. **Multi-user by default — never write "one staff admin by design" again.**
   People get a level per module from PS-01 (`module:<slug>:view|edit|manage`).
   The session carries it; `server/auth.ts` enforces it on every `/api`
   request against **one** policy file, `server/access.ts` (reads → `view`,
   writes → `edit`, listed exceptions). Routes do not check levels themselves;
   a rule that depends on the row is one named function beside the policy
   (MOD-11 `server/ownership.ts`). Screens hide what the level forbids
   (`src/access.tsx`). The standalone local admin always manages. Contract:
   [`docs/ACCESS-LEVELS.md`](./docs/ACCESS-LEVELS.md).
3. **Derived, never stored.** Totals, balances, stock levels, SLA timers,
   deadlines are computed from the rows they come from. Money is integer
   cents. History is append-only, held by triggers: name a history table in the
   `appendOnly(db, {…})` call at the end of `schema` (`server/append-only.ts`), with
   what an erasure may empty. Each module README names its invariants and
   the tests that pin them — keep that section true.
4. **Every write names the person.** `actorOf(res, auth)` goes on audit events
   and history rows; never a service account. `server/change-log.ts`, mounted
   right behind the session gate, records every write that went through — it is
   the floor, not a replacement for a domain history.
5. **Fail closed, loudly.** Production refuses to boot with default or blank
   secrets (`server/guard.ts`); bad config throws at start-up rather than
   falling back silently (`numberFromEnv` in `config.ts`).
6. **No new runtime dependencies** without a reason written down. Server:
   `express` + `better-sqlite3` + Node built-ins (crypto included — no auth,
   ORM or validation libraries). Client: React + Vite.
7. **Domain law comes with its source.** E-invoicing, SEPA, EBICS, tax: test
   against the published schema or reference vectors (see MOD-04's
   `sepa-schema.test.ts`, PS-12's suites). Plausible-looking output is not
   evidence.

## Copy-in files

Some files are carried by every module, identical apart from the module's own
number. `deploy/test/new-module.test.ts` holds every module that has one to
MOD-03's copy, byte for byte after renumbering — exactly these (`GUARDED` in
`scripts/new-module.mjs`): `.npmrc`, `tsconfig.json`, `tsconfig.server.json`, `test/tsconfig.json`,
`scripts/backup.mjs`, `server/auth.ts`, `sso.ts`, `handoff.ts`, `hardening.ts`,
`request-errors.ts`, `shutdown.ts`, `append-only.ts`, `schema.ts`, `guard.ts`, `mcp.ts`, `change-log.ts`, `peer-callers.ts`, `subject-export.ts` (what the module holds about one person; its tables in `server/subject-rows.ts`), `shared/summary.ts`, the languages (`shared/i18n.ts`, `shared/route-words.ts`, `shared/locales/index.ts` and `de.common.ts`, `server/language.ts`, `src/i18n.tsx`, `src/components/LanguagePicker.tsx`, `scripts/messages.mjs` and `.d.mts`; every text a person reads is English inside `t()` and has its translation), `src/access.tsx`,
`src/session.tsx` (opening, signing in again, signing out), `src/view.ts` (the open screen in the address, so Back and reload work),
`src/unsaved.tsx` (asks before typed input is dropped), `src/when.ts` (moments in the viewer's own time), `src/mobile.css` and `src/mobile.ts` (the phone layer), `src/components/AiApps.tsx`, `src/components/ChangeLog.tsx` (who changed what, for `manage`), `src/components/Modal.tsx`, and the tests `access`, `access-levels` (against the module's own `test/access-levels.txt`: every route and the level it asks for), `view`, `handoff`, `sign-out`,
`transport-hardening`, `request-errors`, `schema-version`, `config-env`, `upgrade`, `mcp`, `change-log`, `peer-callers`, `subject-export`, `i18n`, `language`. The one
allowed variant (`VARIANTS`): MOD-01, 07 and 09 have an `auth.ts` of their own —
they sign in their own users and carry no `sso.ts` or `handoff.ts`. What a
module needs beyond a copy-in goes in a file of its own, never into the copy:
`server/tokens.ts` (other signed tokens), `scripts/backup-files.mjs` (directories
backed up beside the database), `test/fixture.ts` (how the handoff and upgrade
suites build and seed it). Change a copy-in in MOD-03, then
`node scripts/new-module.mjs --sync` rewrites every copy; run each suite.
A changed schema raises `SCHEMA_VERSION` in the module's `server/schema-version.ts`:
upgrades run in one transaction and an older build refuses a newer database
(`server/schema.ts`; services: `migrations.ts`).
Files shared by some modules only are copies too: `shared/vat.ts` and
`shared/transfer.ts` (`deploy/test/vat.test.ts` names the modules).
An `href` the server writes (summary, inbox, notifications) is the address of a
screen in the module's `SCREENS` table, `/#invoice?id=12` — `deploy/test/record-links.test.ts`
refuses one no screen opens.
Every HMAC under one `SESSION_SECRET` has its own literal domain (`session.`,
`handoff.`, `embed:`…) — `deploy/test/mac-domains.test.ts` refuses a bare or
shared one. An installable app (registry `constraints.installable`) also carries the
PWA copy-in — `src/pwa/sw.js`, `src/pwa/register.ts`, `scripts/pwa-plugin.mjs`
— kept identical by `deploy/test/pwa.test.ts`.

## Adding a module

```sh
node scripts/new-module.mjs --n <next free number> --slug appointments \
  --title "Appointment Booking" --label Appointments --description "…" --register
```

**First ask whether it is a module at all.** The generator checks the topic
against every existing module (registry + README) and refuses while one already
covers it: extend that module instead — absences, flexitime and project
planning all went into MOD-11, not into modules of their own. If it truly stands alone, re-run with
`--justify "<why this is not part of MOD-xx>"`; the reason goes into the README.

It writes a working module (copy-ins from MOD-03, an example domain from
`scripts/module-template/`, tests green from the first `npm test`) and prints
the remaining manual steps. Then: replace the example domain, write
`server/access.ts`, write the README (invariants, API, **Out of scope**).
Details: [`docs/PROVISIONING.md`](./docs/PROVISIONING.md).

`modules/registry.json` is a **source of truth**: the site, the demos and
`deploy/provision.mjs` derive from it, and `deploy/test/registry.test.ts`
re-derives every claim from each package's `server/config.ts`. A new env var,
secret, service or peer goes in both, or the drift suite fails.

## Building and testing

```sh
# ALWAYS first: modules copy the clients package (file: link), dist included
cd platform/clients && npm ci && npm run build

cd modules/mod-04-invoice-billing && npm ci && npm test   # one module
cd platform/ps-01-identity && npm ci && npm test          # one service
cd deploy && npm ci && npx vitest run                     # registry + drift guards
npm run typecheck                                          # in any package: screens, server and tests
```

After changing `platform/clients`, rebuild it and **reinstall** the modules
(`npm ci`) — they hold a copy, not a link. CI (`.github/workflows/test.yml`)
runs every package's suite; nothing there needs network or Docker. What does
lives in workflows of its own: `stack.yml` (on PRs touching deploy or a
lockfile: `stack-test.mjs` from freshly built images, offline included, an
image scan, and `deploy/caddy-check.mjs` — Caddy itself on every TLS profile),
`integration.yml` (`npm run test:live` against a real counterpart in a
container: PS-03 against Mailpit), `security.yml` (`npm audit` of every
package, weekly too), `codeql.yml`; Dependabot (`.github/dependabot.yml`)
opens the updates. The release images carry no npm: they start, and are
backed up, with `node` alone (`deploy/test/backup.test.ts` holds every
package's `start` and `backup` script to it). Workflows name every action by
commit and the scanner by digest, Dockerfiles their base by digest, a stack other
publishers' images as `deploy/third-party.Dockerfile` does (scanned weekly), and only the `push` job may write to the
registry (`deploy/test/workflows.test.ts`). Image findings that do not
apply go into `.trivyignore`, with the reason. The other
job that downloads is `.github/workflows/einvoice-validation.yml`: a Mustang
jar pinned by SHA-256, to validate every e-invoice MOD-04 would serve against
the EN 16931 and XRechnung schematrons (`npm run einvoice:validate`).
`.github/workflows/images.yml` builds the release images on a `v*` tag (names
from `deploy/images.mjs`, private on GHCR); it runs only on a tag or by hand,
and pushes nothing until `deploy/stack-test.mjs` has run the stack from those
images under Docker — healthchecks, backup → `down -v` → restore, the
update from the previous release, and the install without internet from a
bundle (`deploy/bundle.mjs`, `--offline`).

## Where things are

| Need | Look at |
| --- | --- |
| Contributing, pull requests, DCO, governance | `CONTRIBUTING.md`, `GOVERNANCE.md`, `.github/pull_request_template.md` |
| Module ↔ shell (dashboards) | `docs/SHELL-CONTRACT.md`, `shared/summary.ts` |
| Module ↔ AI assistants (MCP) | `docs/MCP-CONTRACT.md`, `server/mcp.ts`, `server/mcp-tools.ts` |
| Users, roles, access levels | `docs/ACCESS-LEVELS.md`, `server/access.ts`, PS-01 |
| Languages: adding a text or a language, services that write to people | `docs/LANGUAGES.md`, `shared/locales/`, `server/language.ts` |
| Customer master data | `docs/CUSTOMER-MASTER-DATA.md`, PS-11 |
| Reporting views (`report_*`) | `docs/REPORTING-CONTRACT.md` |
| Deploying a customer stack | `docs/PROVISIONING.md`, `deploy/` |
| Internet or company network only, certificates, what leaves the network | `docs/NETWORK.md` |
| Server size for a customer, vs. other SME products | `docs/SERVER-SIZING.md` |
| Licences of what the images and test schemas carry | `docs/LICENSING.md`, `deploy/lib/notices.mjs` |
| Backups, off-host targets, restore | `docs/BACKUP-RESTORE.md`, `deploy/backup.mjs` |
| What personal data lives where | `docs/PII-MAP.md` |
| What a module answers when a person asks for their data | `docs/SUBJECT-EXPORT.md`, `server/subject-rows.ts` |
| Procedure documentation (GoBD) | `docs/VERFAHRENSDOKUMENTATION.md`, `deploy/lib/procedure-doc.mjs` |
| AI on the customer's own server, model classes, evaluation | `docs/LOCAL-AI.md`, PS-14, PS-04 README |
| Mobile use, two-factor sign-in, push & badge | `docs/MOBILE-PLAN.md`, `docs/NOTIFICATIONS-PLAN.md`, PS-01 README |
| Gaps vs. Odoo, module roadmap | `docs/ODOO-GAP-ANALYSIS.md` |
| E-invoices (XRechnung, ZUGFeRD), review and gaps in the standards | `docs/E-RECHNUNG.md`, `docs/E-RECHNUNG-REVIEW.md` |
| Reading supplier invoices into fields | PS-15 README (models only through PS-04 `/api/extract`) |

## Screens everyone can use

`deploy/test/a11y.test.ts` reads every module's screens and refuses: a field
without a name (`<label>` or `aria-label`; a placeholder is none), a row that
opens on a click but holds no button (`className="linklike"`), a dialog that is
not `Modal.tsx` (MOD-15/16: `Sheet.tsx`, below their toast), an error without
`role="alert"`, a text colour under 4.5:1, `outline: none`.

## Style

- TypeScript strict, ESM, `.js` suffixes on relative imports in server code.
- Comments explain **why** — the failure a line prevents, the trade-off it
  makes — not what the next line does. Match the density of the file you edit.
- Errors: `{ error, details? }`; 422 validation, 401 no session, 403 level too
  low, 404 not found (also for another tenant's or customer's data), 409 state
  conflict.
- Commits: imperative subject saying what changes for the reader ("Give every
  module per-person access levels"), body explaining why.
