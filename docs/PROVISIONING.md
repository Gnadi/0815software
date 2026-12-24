# Provisioning: From a Module Selection to a Running Customer Deployment

*The release flow end to end. Companion to
[`DEPLOYMENT-MODEL.md`](./DEPLOYMENT-MODEL.md), which decides the tenancy stance
this document automates.*

## The shape of it

A customer licenses a subset of the modules. That selection determines
everything else: which Platform Services have to run, which secrets exist, which
subdomains Caddy issues certificates for, whether a ticker sidecar is needed, and
which module-to-module bridges are wired. One command turns the selection into a
deployment, and one command proves the deployment works.

```
modules/registry.json          the source of truth: every module, every service
        │
        ├─ deploy/provision.mjs      → customers/<name>/{docker-compose.yml, .env,
        │                              Caddyfile, README.md, manifest.json}
        │
        ├─ deploy/smoke-stack.mjs    → boots exactly that stack locally, in
        │                              production mode, and asserts it works
        │
        └─ deploy/test/registry.test.ts
                                     → re-derives every registry claim from each
                                       package's own server/config.ts (and
                                       server/db.ts for the view contract)
```

Nothing in that chain is hand-maintained twice. The marketing catalogue
(`src/data/modules.ts`), the local demo (`demo/serve.mjs`) and the hosted demo
hub read the same registry, so a new module is a package plus a registry entry.

## 1. The registry

[`modules/registry.json`](../modules/registry.json) declares, per module: its id,
catalogue number, slug, title, short operational label, default port, typical
scope, the Platform Services it integrates with, its module-specific env vars and
secrets, any module peers it bridges to, and its deployment constraints —
`supportsSso`, `embeddable`, `needsPublicBaseUrl`, `acceptsSourceDb`,
`publishesReportViews`, `installable` (an app with a manifest and a service
worker; it needs the HTTPS the generated stack serves, and the shells open it
from the browser's copy when offline — see SHELL-CONTRACT.md, section 5).
Each module also lists its **`grants`**: per service it calls, the scopes it
needs there (`"ps-08-payments": ["intents", "intents:confirm", "refunds"]`). It also carries the
Platform Services with their ports, Caddy route prefixes, URL env var,
tick-driven flag, per-stack secrets and `callsModules` (the service rings back
into modules: workflow and notification webhooks).

Two properties make it trustworthy rather than decorative:

- **Every service is `optional` for every module.** That is the truth: platform
  coupling is opt-in, and each module's `server/platform.ts` degrades to
  `noopPlatform` when a URL is unset. `required` is reserved for a module that
  genuinely refuses to work, and nothing qualifies today.
- **A drift test re-derives every claim from the code.**
  `deploy/test/registry.test.ts` reads each package's own source and compares:
  ports, which `*_URL` vars are actually read, the four constraints (three
  against `server/config.ts`, `publishesReportViews` against the `CREATE VIEW
  report_*` statements in `server/db.ts`), the tick-driven flag, per-service
  secrets, that every granted scope is one the service actually checks and every
  bucket grant names a bucket the module uses, and that no declared env var is
  fictional. Corrupt an entry and the
  suite fails naming the mismatch.

Adding a module: first ask whether it is one. The generator compares the
title, slug and description with every module's registry entry and README and
refuses while an existing module already covers the topic — extend that module
instead (absences went into MOD-11, next to the time they replace), or re-run
with `--justify "<why this is not part of MOD-xx>"`; the reason lands in the new
README under "Why a module of its own". Then build the package, add a registry
entry, add a copy block to `src/data/modules.ts`. `node scripts/new-module.mjs … --register` does all three
— the package from the shared copy-ins and an example domain, with per-person
access levels (`docs/ACCESS-LEVELS.md`) and green tests from the start — and
prints what is left by hand (translations, the pinned module counts in the
deploy suite, the shells' catalogues). Adding a service: build the package, add
a registry entry.

## 2. Generate the stack

**By clicking:** `node deploy/setup.mjs` opens the setup assistant in the
browser. It walks through every step of this document — selection, settings,
DNS, generating, backups, the smoke test and `docker compose up` — and calls
the same functions as the command below
([`deploy/README.md`](../deploy/README.md#the-setup-assistant)). Without Node, the
same assistant runs as the release image `0815software-setup`, with no Docker
access ([how](../deploy/README.md#without-node-the-assistant-as-an-image)).

**On the command line:**

```sh
node deploy/provision.mjs \
  --customer blaustern \
  --modules mod-04-invoice-billing,mod-13-offers \
  --domain blaustern.example.com \
  --out ./customers/blaustern \
  --acme-email ops@blaustern.example.com
```

What it decides for you:

- **The minimal service set.** MOD-04 + MOD-13 bring up PS-01, PS-03 to
  PS-08, PS-10 to PS-12 and PS-15 — eleven, not fifteen. Services nobody references
  are not started. `--all-services` overrides this when you want the full
  platform available for later.
- **The browser's memory.** With PS-13 in the stack, `--browsers <n>` (1–20,
  default 2) sets how many browsers run at once and gives the container
  0.5 GB + 0.4 GB per browser, at least 2 GB. Size the host to match:
  [`SERVER-SIZING.md`](./SERVER-SIZING.md).
- **Fresh secrets.** Every one generated with `randomBytes(32).toString('hex')`:
  per-service `SESSION_SECRET`, `ADMIN_PASSWORD`, `WEBHOOK_SECRET`,
  `SIGNING_SECRET`, PS-04's `AI_ENCRYPTION_KEY`, PS-05's `INTEGRATION_ENCRYPTION_KEY`, PS-12's
  `EBICS_KEY_SECRET` (**see the warning below**), and per-module
  `ADMIN_PASSWORD` / `SESSION_SECRET` / `INTAKE_SECRET`. No two customers share a
  value and none is a repo default, which matters because every container runs
  `NODE_ENV=production` and the boot guard refuses known dev defaults.
- **One machine token per caller.** Each module that calls a service gets its
  own `MODxx_PLATFORM_SERVICE_TOKEN`; each service gets `SERVICE_CALLERS`
  listing exactly the callers the registry grants on it, each with only those
  scopes. A module that does not list a service holds no token it accepts —
  MOD-01 has nothing PS-12 knows, the shop (MOD-07) may start and refund payments
  on PS-08 — its own, not MOD-04's — but not read the ledger. The ticker (`STACK_TICKER_TOKEN`, `tick`),
  alerting and the backup's ops events (`STACK_OPS_TOKEN`, `ops` on PS-03) and
  the subject export (`STACK_OPERATOR_TOKEN`, `export` on the services that know people and,
  by its SHA-256 in `PEER_CALLERS`, on every module) are callers of
  their own; PS-01 has its own towards PS-03. Modules that call each other work the
  same way: the caller has a `MODxx_PEER_TOKEN` of its own, the module it calls
  gets `PEER_CALLERS` with only that token's SHA-256 and what the caller may ask
  for — `transfer`, `read` (summary, inbox), `employment` (MOD-05 tells MOD-11
  somebody's last working day), `export` (what a module holds about a person, the
  operator's alone: [`SUBJECT-EXPORT.md`](./SUBJECT-EXPORT.md)) or `session`, which signs somebody
  in and is given to the shells (MOD-15, MOD-16) alone. The public shop calls
  nobody and holds no such token: whoever breaks into it finds nothing that
  opens another module. Rotate a token by replacing it in `.env` (a peer token
  and the operator's with its `_SHA256` line) and restarting.
- **Narrow egress.** Services refuse outbound calls into private address space.
  Only a `callsModules` service (PS-02, PS-03) is given `EGRESS_ALLOW_HOSTS`,
  and it lists the stack's module hosts — never a service, so a webhook cannot
  be aimed at PS-01 or PS-12 from inside the network.
- **Routing.** One subdomain per module from its registry label
  (`invoicing.`, `offers.`), plus the platform subpath routes for the included
  services on the bare domain.
- **The ticker** — only if the stack contains a tick-driven service (PS-02, 03,
  05, 08). A stack of PS-07 alone gets no sidecar.
- **Cross-cutting env.** Internal container URLs (`http://ps03:4003`),
  `IDENTITY_URL` only where the registry says `supportsSso` (so MOD-01/07/09
  never get one) and in every service, each time with `IDENTITY_ORG` — a service
  takes only that organization's administrators, `PUBLIC_BASE_URL` set to the module's real external URL where
  `needsPublicBaseUrl`, and persisted directories moved onto the volume.
- **Module bridges.** A registry `peers` entry is wired only when the peer module
  is in the *same* stack: a customer who licensed MOD-04 without MOD-13 gets no
  `OFFERS_URL`, and MOD-04's offer-import endpoint answers 501.

Two cases need attention:

- **MOD-08 Reporting Suite** *can* report on another module's database, opened
  read-only. This is **optional**: with no flag, MOD-08 is provisioned
  standalone against its own generated source database, which is a valid
  single-module stack. Pass `--source-db <module-id>` to point it at another
  selected module instead; the generator mounts that module's volume read-only
  at `/source`, sets `SOURCE_DB_PATH`, and makes MOD-08 wait for the owning
  module to be healthy, because a fresh volume has no database file yet.
  **If that module declares `publishesReportViews`, the generator also sets
  `SOURCE_VIEWS_ONLY=true`**, so MOD-08 is restricted to the published
  `report_*` views and never sees the source's private tables — no hand edit
  needed. A source that publishes no views is left unrestricted, because
  implying a contract that does not exist would restrict MOD-08 to nothing.
  The summary line says which case applied. See
  [`REPORTING-CONTRACT.md`](./REPORTING-CONTRACT.md).
- **Values only the customer can supply** — the seller name, address and VAT id,
  the ACME contact — are written as `FILL-ME-IN` and listed in the summary.

`--force` is required to overwrite a non-empty output directory.

### What lands in the directory

| File | What it is |
| ---- | ---------- |
| `docker-compose.yml` | The stack. Generated — re-run the generator, do not hand-edit. |
| `.env` | Every secret and setting. **This is key material**: created `0600`, in a directory created `0700`. |
| `Caddyfile` | TLS + routing for the domain and each module subdomain. |
| `README.md` | Bring-up, credentials, backup/restore, upgrade path. |
| `manifest.json` | The resolved selection. What an upgrade or an audit reads later. |

The generated directory belongs in the **customer's** private ops repository, not
this one — `/customers/` is gitignored here for that reason. Keep `.env` out of
version control wherever it lives, and back it up separately from the volumes: a
restored volume is useless with the wrong `SESSION_SECRET`.

## 3. Prove it before it goes live

```sh
node deploy/smoke-stack.mjs --manifest ./customers/blaustern/manifest.json
# or through npm:  cd deploy && npm run predeploy -- --manifest <path>
```

No Docker. It boots exactly the services and modules in the manifest as local
processes, in production mode, with freshly generated secrets, and asserts:

- every service and module answers `/api/health` and `/api/ready`;
- every platform URL wired into a module is reachable, every declared module
  bridge resolves, PS-11 resolves a party, and PS-07's audit chain verifies;
- **each module still boots standalone**, with no service URLs at all, and serves
  its API — the guarantee the whole catalogue is sold on, checked rather than
  assumed;
- single sign-on works for the modules the registry marks `supportsSso` and is
  *absent* for the ones it does not;
- security headers are present on module responses;
- the boot guard really refuses a default secret (a module and a service are each
  spawned with one and must exit non-zero);
- the generated `.env` has no `FILL-ME-IN` left, no value a boot guard would
  reject, and defines every variable the compose file references.

A seven-service stack takes about ten seconds. All modules against every
service takes about twenty.

`deploy/smoke.mjs` is the narrower, older check: every Platform Service, no
modules. Use it to validate a checkout before building images.

## 4. Bring it up

With `--image-version` the stack pulls the release images CI built
([`deploy/README.md`](../deploy/README.md#release-images-instead-of-a-build-on-the-host)):
`docker login ghcr.io` once while they are private, then `docker compose pull &&
docker compose up -d` — no repository on the host. Add `--image-digests
images-<v>.json` (the release's CI artifact) to pin every image to the digest
that release published ([how](../deploy/README.md#release-images-instead-of-a-build-on-the-host)).
Without `--image-version`, the images are built from the checkout:

```sh
cd customers/blaustern
$EDITOR .env                 # fill in every FILL-ME-IN
docker compose up -d --build
docker compose ps            # every container should become healthy
```

DNS for the platform domain **and every module subdomain** must point at the host
before the first start, or Caddy cannot complete the ACME challenge.

**In the company network only** (`--network internal`, nothing reachable from
the internet), the names go into the company's own DNS and the certificate
comes from the company (`--tls files`) or from Caddy's own authority (`--tls
internal`), whose root the IT hands to every device once. Mail then goes
through the company's own server (`--mail smtp`). Each stack's README lists
what leaves the network, host by host. See [`NETWORK.md`](./NETWORK.md).

**Without internet** (`--offline`, needs `--image-version`): compose never
pulls; the images and the local model come as a bundle from `deploy/bundle.mjs`,
loaded on the host with the bundle's `load.sh`. See [`NETWORK.md`](./NETWORK.md),
"Installing without internet".

**Mail.** Without `--mail` a stack sends nothing: PS-03 logs each mail and the
README says so. `--mail smtp` (the company's mail server) or `--mail resend`
adds the settings to fill in.

**Language.** `--language de` makes what the stack writes by itself —
notifications, mails, documents — German (default `en`; the generator says which
it chose, and a re-run keeps it): `DEFAULT_LANGUAGE` for every module and every
service that writes to people (registry `writesToPeople`). On the screens
everybody chooses their own. See [`LANGUAGES.md`](./LANGUAGES.md).

**Before the shop opens.** MOD-07 starts selling to businesses only and with
blank legal pages. Fill in Admin → Shop settings (seller, terms, privacy); to
sell to consumers as well, the right of withdrawal, a phone number and the
shipping note too, and set up `--mail`: they are owed a confirmation and a
withdrawal receipt by mail.

**The first sign-in.** On its first start PS-01 creates the customer's
organization (`IDENTITY_ORG`) with one owner: `OWNER_EMAIL` (default
`admin@<domain>`, or `--owner-email`) and `PS01_OWNER_PASSWORD`, both in
`.env`. Sign in to any module with them, change the password, add everyone
else. PS-01 reads them once — editing them later changes nothing, and a
re-provision keeps them. MOD-09 signs in its own users: its first administrator
is `admin` with `MOD09_ADMIN_PASSWORD`, read only while it has none.

**No example data.** Every module and service of a stack starts empty and
without demo accounts; only `DEMO_DATA=true` (the public demo, `deploy/demo`)
loads them. An empty PS-01 with no owner, or MOD-09 with no administrator,
refuses to start. An older installation keeps the rows it has, but MOD-01 and
MOD-09 close every example account whose password is still the published one. A stack provisioned
before this started with them; PS-01 now names them in its log at every start
until they are disabled.

### Phones, push and two-factor sign-in

Reaching the stack from outside the office is the point of serving it over
HTTPS on its own domain — so, before people use it on their phones:

- **Require two-factor sign-in** (a shell → Account → Administration). Each
  person sets it up at their next sign-in, in whichever module they open.
- **Push** works out of the box when PS-03 is in the stack: the generator
  mints `PS03_VAPID_PRIVATE_KEY` (keep it — rotating it orphans every
  device's subscription) and sets `VAPID_SUBJECT` to the ACME contact.
  PS-03 must reach the browsers' push services (`fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, `web.push.apple.com`,
  `*.notify.windows.com`) through the host's firewall.
- **Who hears about the stack itself** — a module down, a failed backup — is
  set in Account → Administration ("Stack alerts go to"). With the
  monitoring profile, Alertmanager sends there as well as to the operator's
  receiver.
- **MOD-07 shop orders** are announced to `ORDER_NOTIFY_RECIPIENTS`
  (comma-separated emails) — the shop signs its staff in itself.
- **Every module installs as an app** ("Add to Home Screen"). On an iPhone,
  push only reaches the installed app, never a Safari tab.

## 5. Upgrade

```sh
node <repo>/deploy/backup.mjs run customers/blaustern   # first: there is no way back but this
cd <repo> && git pull
cd customers/blaustern && docker compose up -d --build
```

Schema migrations are append-only and idempotent and apply on boot, so rolling a
customer forward is pull + rebuild + restart. They only go forward: a build that
is older than the database refuses to start on it, so going back means restoring
the backup from before (`deploy/backup.mjs restore`). Re-run the stack smoke test
afterwards.

**If the selection changed** — the customer licensed another module — re-run
`provision.mjs` with `--force --keep-secrets` (or open the stack in the setup
assistant, which does the same). It regenerates `docker-compose.yml` and
`Caddyfile` from the new selection and carries every secret and filled-in value
of the existing `.env` over, minting only the new module's entries. That
includes the keys of a service you leave out this time, and lines you added:
they move into a section of their own at the end of the file, because the
service's volume still holds data only that key opens. Options you do not
repeat (`--mail`, `--tls`, `--org`, `--image-version` …) are taken from
`manifest.json`, and the run says which; `--reset-options` starts from the
defaults. `monitoring/alertmanager.yml` is left alone once a receiver is in it,
and the `.env` that was replaced stays as `.env.<time>` (0600) until you delete
it. Settings of your own belong in `docker-compose.override.yml`, which the
generator never writes. Without
`--keep-secrets`, `--force` writes a `.env` of fresh secrets, and reconciling it
by hand is on you. `manifest.json`
records what the previous run resolved, which is what makes that diff readable.

### ⚠️ PS-12's `EBICS_KEY_SECRET` is not like the other secrets

`generateSecrets` mints a fresh random value for **every** declared secret on
every run, `--force` included — only `--keep-secrets` carries the old ones over. For the other secrets that is a nuisance: a
rotated `SESSION_SECRET` logs everyone out, and the fix is to log back in.

`EBICS_KEY_SECRET` encrypts the RSA private keys that sign payments. Rotating it
does not log anyone out — it makes every stored bank key undecryptable, and the
only recovery is a fresh key exchange with the bank: new keys, a new INI letter,
signed by hand and posted, and days of no payments while it is processed.

So when a stack contains PS-12, re-provision with `--keep-secrets` (the setup
assistant's default), or **copy the running `EBICS_KEY_SECRET` into the
regenerated `.env` before bringing the stack back up**, and keep a copy of it
wherever that customer's other unrecoverable material lives. PS-12 refuses to
boot when the configured secret cannot decrypt what is already stored, which
turns this from silent data loss into a startup failure — but the backup is
what actually saves you.

Back it up **before the first key is generated**, not after the first payment.
[`platform/ps-12-banking/FIRST-CONNECTION.md`](../platform/ps-12-banking/FIRST-CONNECTION.md)
is the runbook for bringing a real bank connection up, and that is step 0 in it.

## 6. Decommission

`docker compose down -v` alone is not the erasure of a customer: the backups are
still there. In this order:

1. **Hand over or keep what the law keeps.** Invoices, bank statements and
   payroll records have to be kept for years (§ 147 AO, § 132 BAO) — by the
   customer, whoever ran the server. Agree in writing who holds them, and give
   the customer a last archive with its passphrase before anything is deleted.
2. **The running data:** `docker compose down -v` deletes every volume of this
   stack.
3. **The backups:** every target in `backup.env` holds up to twelve monthly
   archives. Delete this stack's archives there (`backup.mjs list` names them),
   and look for versions or snapshots the storage keeps on its own.
4. **The stack folder:** `.env` with its secrets, `backup.env`, `certs/`,
   `restore-*/`, `.backup-work/` — and the passphrase in the password manager.
5. **Outside this server:** what was sent to others stays with them — the AI
   vendor, Stripe, the mail provider, the bank.

Only then can the erasure be confirmed (Art. 28(3)(g) GDPR).

## Non-goals

- **No shared multi-tenant instance.** Unchanged; see
  [`DEPLOYMENT-MODEL.md`](./DEPLOYMENT-MODEL.md).
- **No orchestration beyond Compose.** A per-customer stack is a handful of Node
  processes on SQLite; a single modest VM is the expected footprint. Kubernetes
  would be a different document, not a flag.
- **No secret manager integration.** The generator writes a `.env` because that
  is what Compose reads. Piping those values out of a vault instead is a
  deployment-time substitution, deliberately left to the operator.
- **The generator does not talk to anything.** It writes files. It never contacts
  a host, a registry or a DNS provider, so it is safe to run and diff repeatedly.

## Provisioning a stack with MOD-15 Workspace

Nothing extra to pass. When the selection includes `mod-15-workspace`, the
generator wires it to every other module in that stack — `<MODULE>_URL` for the
internal address it reads summaries from, `<MODULE>_PUBLIC_URL` for the origin
a browser uses to frame or link to it — and sets `SHELL_ORIGIN` on every module
whose registry entry has `constraints.embeddable`.

That reciprocity is what turns on framing and session handoff. It is deliberately
NOT in the registry: whether a module is framed depends on whether the customer
licensed a shell, which is a property of the selection rather than of the module.
A stack without the Workspace leaves `SHELL_ORIGIN` unset everywhere, and every
module keeps its blanket `X-Frame-Options: DENY`.

Three modules never receive it — MOD-01, MOD-07 and MOD-09 — because their end
users are not staff. They appear on the board as figures and open in a new tab.
See [`SHELL-CONTRACT.md`](./SHELL-CONTRACT.md).
