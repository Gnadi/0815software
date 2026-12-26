# Deployment

One platform stack for **one customer** — see
[`docs/DEPLOYMENT-MODEL.md`](../docs/DEPLOYMENT-MODEL.md) for the tenancy
stance.

There are two ways in:

- **[`setup.mjs`](#the-setup-assistant) — the setup assistant.** `node
  deploy/setup.mjs` opens a wizard in the browser that walks through the whole
  setup by clicking: modules, domain, company details, DNS, generating the
  stack, backups, the trial run and `docker compose up`. Start here.
- **[`provision.mjs`](#provisioning-a-customer-stack) — generate a stack from
  a module selection.** This is the normal path: pick the modules the customer
  licensed and get a compose file, fresh secrets, TLS routing, a README and a
  manifest, with exactly the Platform Services that selection needs.
Read [`docs/PROVISIONING.md`](../docs/PROVISIONING.md) for the release flow
end to end.

## The setup assistant

```sh
node deploy/setup.mjs          # or: cd deploy && npm run setup
```

Starts a small local web server on `127.0.0.1:8815` and opens it in the
browser — Windows, macOS and Linux alike; Node 22.13 or newer is all it needs, no
`npm ci`. The wizard asks, in German or English and with every choice
explained:

1. **Customer & domain** — the short name is suggested from the company name;
   and the company's language.
2. **Modules** — the catalogue with each module's description.
3. **Platform** — which Platform Services the selection pulls in and why,
   the ticker, module bridges, MOD-08's source database, PS-13's browsers.
4. **Company details** — the seller name, address, VAT id …, written straight
   into `.env`: no `FILL-ME-IN` left to edit by hand.
5. **Server & DNS** — from the internet or the company network only, and
   there where the certificate comes from ([`docs/NETWORK.md`](../docs/NETWORK.md));
   the A records to create, a memory guideline
   ([`SERVER-SIZING.md`](../docs/SERVER-SIZING.md)) and the output folder.
6. **Generate** — writes the stack and shows the admin credentials.
7. **Backups** — NAS folder, SFTP or S3 targets into `backup.env`, the
   passphrase to put in the safe, a test of every target, the cron line.
8. **Check & start** — `npm ci` for the packages the trial run boots,
   `smoke-stack.mjs`, then `docker compose up -d --build`, each with its
   output streaming into the page.

Opening an existing stack from the start page re-provisions it (a module
added, say) and **keeps every secret** of its `.env` — the same as
`provision.mjs --force --keep-secrets`, so `EBICS_KEY_SECRET` survives.

The assistant decides nothing itself: it fills in `provision.mjs`'s options
and calls `parseArgs`, `planStack` and `writeStack`, so the wizard and the
command line cannot drift. It listens on the loopback interface only, refuses
a foreign `Host` header, and every API call needs the random token in the
link it prints. On a server without a desktop, forward the port —
`ssh -L 8815:127.0.0.1:8815 <server>` — and open the link on your machine.
`--port <n>` and `--no-open` change the defaults.

### Without Node: the assistant as an image

A Windows or macOS machine with Docker Desktop, or a bare Linux host, needs
neither Node nor a checkout. A release (`v*` tag, [`images.yml`](../.github/workflows/images.yml))
also builds `ghcr.io/gnadi/0815software-setup:<version>`
([`setup.Dockerfile`](./setup.Dockerfile)). The images are private, so sign in
first with a GitHub token that may read packages:

```sh
docker login ghcr.io

# Linux / macOS — --user so the files it writes belong to you, not root
docker run --rm -it -p 127.0.0.1:8815:8815 -v "$PWD/stacks:/stacks" \
  --user "$(id -u):$(id -g)" -e SETUP_HOST_DIR="$PWD/stacks" \
  ghcr.io/gnadi/0815software-setup:1.2.0
```

```powershell
# Windows PowerShell
docker run --rm -it -p 127.0.0.1:8815:8815 -v "${PWD}\stacks:/stacks" `
  -e SETUP_HOST_DIR="${PWD}\stacks" ghcr.io/gnadi/0815software-setup:1.2.0
```

Open the link it prints. In the container the assistant differs in what it
cannot reach, by design:

- **No Docker socket.** Whoever holds the socket controls the host, so the
  assistant starts nothing: the last step shows the `docker login`,
  `docker compose pull` and `up -d` to run in the stack's folder (with the
  host path from `SETUP_HOST_DIR`, backslashes on Windows), then checks each
  module's public `/api/health` and says which answer.
- **Only the mounted folder.** Stacks go below `/stacks`; a folder outside it
  is refused, because it would vanish with the container.
- **Release images only.** A stack it writes pulls the images of the
  assistant's own version (there are no sources to build from), so the
  version field is preset and required.
- **No trial run, no backup test.** The trial run needs the module packages,
  and testing a target needs the backup job. The backup page writes
  `backup.env`; on the server the stack's own `backup.sh` runs the backups —
  this same image as a short job started by cron, with the Docker socket the
  assistant never gets ([`BACKUP-RESTORE.md`](../docs/BACKUP-RESTORE.md#scheduling)).

The `Host` check accepts any loopback port (the published one may differ from
8815) and still refuses a LAN address or a domain.

## Provisioning a customer stack

```sh
node deploy/provision.mjs \
  --customer blaustern \
  --modules mod-04-invoice-billing,mod-13-offers \
  --domain blaustern.example.com \
  --out ./customers/blaustern
```

Reads [`modules/registry.json`](../modules/registry.json), resolves the
selection to the **minimal** set of Platform Services those modules actually
reference (the two above need seven, not eleven), and writes `docker-compose.yml`,
`.env`, `Caddyfile`, `README.md` and `manifest.json`. Every secret is generated
fresh with `crypto.randomBytes(32)`, so no two customers share one and none is
a repo default. Values only the customer can supply — the seller VAT id, the
ACME contact — are written as `FILL-ME-IN` and listed in the summary.

Each module gets a subdomain (`invoicing.<domain>`, `offers.<domain>`); the
Platform Services keep their subpath routes on the bare domain. The ticker
sidecar is included only when the stack contains a tick-driven service.

For a stack in the company network only, add `--network internal --tls
internal` (Caddy's own authority) or `--tls files` (the company's certificate
in `certs/`), and optionally `--bind <ip>` — see
[`docs/NETWORK.md`](../docs/NETWORK.md). `--mail smtp|resend` says how PS-03
sends mail (default: not at all); the generated README lists, under "What
leaves the network", every outside host the stack's services may reach.
`--language de` sets the language the stack itself writes in — notifications,
mails, documents ([`docs/LANGUAGES.md`](../docs/LANGUAGES.md); default `en`).
`--offline` (with `--image-version`) is for a host without internet: compose
never pulls, and `node deploy/bundle.mjs create --stack <dir>` packs the images
(and the local model) into a bundle whose `load.sh` loads them there.

Useful flags: `--all-services` (include every service regardless of the selection),
`--source-db <module-id>` (optional — point a module that accepts a source
database, i.e. MOD-08, at another selected module's volume instead of its own
data; when that module declares `publishesReportViews` the consumer is
restricted to those views automatically via `SOURCE_VIEWS_ONLY=true`), `--org`
(PS-01 organization slug, defaults to the customer), `--acme-email`, `--force`
(overwrite a non-empty `--out`), `--keep-secrets` (with `--force`: carry every
secret and filled-in value of the existing `.env` over, so a re-run rotates
nothing), `--help`.

Run `node deploy/provision.mjs --help` for the full list and the module ids.

### Release images instead of a build on the host

```sh
node deploy/provision.mjs … --image-version 1.2.0
```

writes `image: ghcr.io/gnadi/0815software-<package>:1.2.0` for every service
and module instead of `build:`, so the customer's host needs Docker and nothing
else — no checkout of this repository, no Node. The images come from
[`.github/workflows/images.yml`](../.github/workflows/images.yml): a tag
`v1.2.0` builds one image per Platform Service and Business Module and pushes
it to GHCR, plus `images-1.2.0.json` with every digest as a build artifact.
Run it by hand with *push* off to build without publishing. The names come
from [`images.mjs`](./images.mjs), which both the workflow and the generator
read. `--image-registry` points at another registry.

The images start **private** (GHCR's default for a new package). A host then
signs in once with `docker login ghcr.io` and a GitHub token allowed
`read:packages`; the generated README says so. Upgrading means taking a backup,
re-provisioning with the new version (`--force --keep-secrets`) and
`docker compose pull && docker compose up -d`. Migrations only go forward, so
going back is the older version **plus** the backup taken before the upgrade.

**Pinning by digest.** A tag can be pushed again; a digest names exactly the
bytes that release built, scanned and published. (The stack test builds its own
few images from the same commit and the same Node base, itself named by digest —
the same recipe, not the same file.) The release run leaves `images-<version>.json` among its
artifacts (Actions → the run → *Artifacts*; GitHub keeps them 90 days, so
store the file with the release notes). Pass it once:

```sh
node deploy/provision.mjs … --image-version 1.2.0 --image-digests images-1.2.0.json
```

Every `image:` then reads `…:1.2.0@sha256:…`, and the manifest records the
digests. The list must be for that version and registry and cover every image
of the stack, or the generator refuses: a half-pinned stack would look pinned
and still follow a tag. A re-provision (`--force`) keeps the pins while the
version stays; an upgrade needs the new release's list, or it runs on tags.
In the setup assistant it is *Server & DNS → Erweitert → Digest-Liste*; in its
container the file has to be in the mounted folder.

### The stack test: a release as a customer runs it

[`stack-test.mjs`](./stack-test.mjs) provisions a small stack (MOD-03 with
PS-01, PS-03 and PS-07) on release images and drives it with Docker:

```sh
node deploy/stack-test.mjs --image-version 1.2.0 --build                        # build here, then test
node deploy/stack-test.mjs --image-version 1.2.0 --from-version 1.1.0 --build   # plus the update path
```

1. every container passes its healthcheck (`docker compose up --wait`);
2. a product is written through MOD-03's API, signed in through PS-01;
3. with `--from-version`: it starts on the older release, backs up,
   re-provisions with `--keep-secrets`, pulls the new images, and the product
   is still there — the upgrade the stack README prescribes;
4. `backup.mjs run`, a second product, `docker compose down -v` (every volume
   gone), `backup.mjs restore --apply --yes`: the first product is back and the
   second is not, so the data came out of the archive.

The release workflow runs it **before** any image is pushed (the `build` job
needs `stack-test`), and on a tag it also updates from the previous `v*` tag
when that release has images on GHCR. A test stack keeps Caddy off (no
certificates for a domain nobody owns) and publishes MOD-03 on `127.0.0.1`
only, through a `docker-compose.override.yml` beside the generated file.

## Smoke-testing a stack before it goes live

```sh
node deploy/smoke-stack.mjs --manifest ./customers/blaustern/manifest.json
# or, without generating a stack first:
node deploy/smoke-stack.mjs --modules mod-04-invoice-billing,mod-13-offers
```

Boots exactly the services and modules in the manifest as local processes — no
Docker — in production mode with freshly generated secrets, and asserts:

- every service and module answers `/api/health` and `/api/ready`;
- every platform URL wired into a module is reachable, and PS-07's audit chain
  verifies;
- each module still boots **standalone**, with no service URLs at all, and
  serves its API — the guarantee the whole architecture rests on;
- single sign-on works for the modules the registry marks `supportsSso`, and is
  absent for the ones it does not (MOD-01/07/09);
- security headers are on module responses, not only service responses;
- the production boot guard really does refuse a default secret;
- the generated `.env` has no `FILL-ME-IN` left, no value a boot guard would
  reject, and defines every variable `docker-compose.yml` references.

A seven-service customer stack runs in ~11s; every module against every
service in ~21s. `cd deploy && npm run predeploy -- --manifest <path>` is the
same thing through npm, and the generated customer README points the operator
at it.

`deploy/smoke.mjs` remains the narrower check: every service, no modules.

## Tests

```sh
cd deploy && npm install && npm test
```

Offline, no Docker: the registry drift suite (every registry claim re-derived
from each package's own `server/config.ts`) plus the provisioning suite
(service resolution, ticker logic, secret uniqueness, the MOD-08 source-db
rules, clobber refusal, and the invariant that every `${VAR}` in a generated
artifact is defined in the generated `.env`).

## What a container may do

Every container of a generated stack runs behind the same fence
(`FENCE` in `provision.mjs`, `deploy/run-as-node.mjs`):

- **Not root.** The entrypoint hands the volume to the `node` user and becomes
  it; the service runs without a single capability and cannot get one back
  (`no-new-privileges`). A volume from a release that still ran as root is
  handed over on the first start — nothing to do by hand.
- **A read-only disk.** Only `/data` (the volume) and `/tmp` (memory, empty
  after a restart) can be written, so code that gets in cannot stay in.
- **A memory ceiling** (1 GB; PS-13 by its number of browsers) and **a log
  ceiling** (5 × 10 MB per container): one that leaks or chatters does not take
  the server with it. Raise either in `docker-compose.override.yml`.

A command inside a running container names the user, because `exec` does not
pass the entrypoint: `docker compose exec -u node <service> node …`. Files go in
through `docker compose run --rm -v "$PWD/dir:/import:ro" <service> …`;
`docker compose cp` cannot write to a read-only container.

Routing, on `https://<platform domain>`: `/identity` → PS-01, `/workflow` →
PS-02, `/notify` → PS-03, … (`routePrefix` in `modules/registry.json`), and one
subdomain per module.

### What is open to the outside

From outside, `/api/metrics` and `/api/tick` of every service answer 404: Prometheus
and the ticker ask inside. Modules' answers are compressed (`encode zstd gzip`).
`--admin-from 203.0.113.7,10.0.0.0/24` opens the services' own addresses to those
networks only; PS-01, the payment webhooks and the connectors' callbacks stay
reachable, because people and other companies' servers need them
(`PUBLIC_PATHS` in `provision.mjs`). It is for whoever knows where they
administer from: `export-subject.mjs` and every API call of an administrator then
have to come from there. Docker may show a visitor over IPv6 as its own bridge
address (172.16.0.0/12), so do not put that range on the list.

**Other publishers' images** — Caddy, curl, the monitoring — are named with version
and digest in [`third-party.Dockerfile`](./third-party.Dockerfile). Dependabot
raises them, `security.yml` scans them weekly, and a bundle carries exactly them.
The model engine is pinned in `local-models.mjs` and raised only with a new
evaluation (docs/LOCAL-AI.md).

## Tickers

The `ticker` sidecar POSTs `/api/tick` to PS-02/03/05/08/12, each on a clock of its
own, once a minute with
the service token (advancing schedulers, delivery queues, sync jobs, and mock
settlements). Alternatively set `TICK_INTERVAL_MS` on those services to use
their in-process timers.

## Observability

Every service exposes `GET /api/ready` (DB reachable + schema fully
migrated — this is what the compose healthchecks poll) and `GET /api/metrics`
(Prometheus text format): request counters by route/status plus domain gauges
— dead-lettered deliveries/messages (PS-02/03), pending sync jobs (PS-05),
stuck payment intents (PS-08), and PS-07's `audit_chain_valid` (0 = the
tamper-evident chain is broken — alert on it). Services log one JSON line per
request with an `X-Request-Id` that is propagated when supplied by the caller.

## Monitoring

A generated stack ships `monitoring/` (Prometheus, Alertmanager,
blackbox-exporter, node-exporter) behind a compose profile:

```sh
cd /opt/customers/xy
$EDITOR monitoring/alertmanager.yml     # a real receiver goes here
docker compose --profile monitoring up -d
```

Prometheus scrapes each service's `/api/metrics` — request counters plus the
domain gauges — and probes `/api/ready` on every service **and** module through
blackbox-exporter, because the modules publish no Prometheus metrics of their
own. The alert rules are generated for the stack's actual selection, so a rule
can never watch a metric nobody publishes: `deploy/test/monitoring.test.ts`
re-derives every target from the plan and every metric name from that service's
source.

The rules cover a container down or unready and sustained 5xx, plus the
failures that are otherwise silent: a disk filling up, a certificate about to
end (asked through Caddy, under every public name), a backup older than 36 hours
or none at all (`backup.mjs` leaves the time of the last good one in
`monitoring/textfile/`, where node-exporter reads it), a queue that stops draining (the ticker
died, and mail is quietly not going out), dead letters, payments stuck in
processing, and an audit chain that no longer verifies.

Both listen on the host alone: `ssh -L 19090:localhost:19090 -L 19093:localhost:19093 <host>`,
then http://localhost:19090 and http://localhost:19093.

Alertmanager is deliberately not routed through PS-03 — an alerting path
through the system it watches goes quiet exactly when it matters.

## Backups

```sh
node deploy/backup.mjs setup /opt/customers/xy    # where should backups go? writes backup.env, tests it
./backup.sh /opt/customers/xy                     # the nightly job (cron), = backup.mjs run
```

Where backups go is configured per stack in **`backup.env`** beside its
`.env` — written by `provision.mjs` with a generated passphrase and no target,
and filled in by `setup` (or by hand; the file explains itself). A target is a
mounted NAS folder (`/mnt/nas/0815`), a NAS or server over SFTP
(`sftp://backup@nas.local/backups/0815`) or any S3-compatible bucket
(`s3://bucket/prefix`); list several, separated by spaces.

Each run asks the stack which containers are running and snapshots every one
that ships `scripts/backup.mjs` — the services **and** every module, which is
where the invoices, offers and tickets are — online-consistent (better-sqlite3's
backup API, never a file copy of a live database), files folders included for
MOD-01, MOD-08 and MOD-09. The snapshots, the stack's `.env`, compose file and
manifest become one archive, encrypted with AES-256-GCM (scrypt key from
`BACKUP_PASSPHRASE`), copied to every target and thinned there by retention
(7 daily / 4 weekly / 12 monthly). `BACKUP_ALERT_URL` hears about failures,
`BACKUP_HEARTBEAT_URL` about every success; `backup-status.json` holds the
last outcome. The exit code is non-zero unless every container was backed up
and every target holds the archive.

```sh
node deploy/backup.mjs check   <stack>   # config valid, every target writable (--test-alert)
node deploy/backup.mjs list    <stack>   # archives per target
node deploy/backup.mjs verify  <stack>   # fetch + decrypt the newest everywhere: the restore drill
node deploy/backup.mjs restore <stack> [--archive NAME] [--apply --yes]
```

A stack on release images has the same commands as `./backup.sh check|list|
verify|restore …` in its folder, which runs them from the release's `setup`
image: that host needs Docker and nothing else
([Scheduling](../docs/BACKUP-RESTORE.md#scheduling)).

Host requirements otherwise: Docker, Node 22.13 or newer, `tar`, and the `sftp` client for sftp://
targets. Nothing is installed from npm — S3 signing and the encryption are
Node built-ins, tested against AWS's published signature examples.

The runbook — choosing targets, mounting a NAS, the passphrase, restoring onto
a new host — is [`docs/BACKUP-RESTORE.md`](../docs/BACKUP-RESTORE.md). Restore
itself is covered by tests that destroy data and read it back:
`deploy/test/backup-offsite.test.ts` (a whole stack onto an empty host),
`modules/mod-04-invoice-billing/test/backup-restore.test.ts`,
`modules/mod-09-document-management/test/backup-restore.test.ts` and
`platform/ps-11-customers/test/backup-restore.test.ts`.

## Upgrades

```sh
git pull
docker compose up -d --build
```

Each service applies its pending schema migrations on boot
(`server/migrations.ts`); migrations are append-only and idempotent, so
rolling a customer forward is pull + rebuild + restart.

## Smoke test (no Docker needed)

```sh
node deploy/smoke.mjs
```

Boots every service locally in production mode with generated secrets,
waits for every `/api/health`, and verifies the cross-service identity seam:
a PS-01 owner session (holds `platform:admin`) is accepted by PS-02, a member
session is rejected, and security headers are present. Use it to validate a
checkout before building images.

## Decommissioning a customer

`docker compose down -v` deletes the volumes, not the backups. The whole list is
in [`docs/PROVISIONING.md`](../docs/PROVISIONING.md#6-decommission).
