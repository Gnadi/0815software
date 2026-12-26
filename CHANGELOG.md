# Changelog

Notable changes for people who run or use 0815software. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/). One version covers the whole
repository — the release images of a stack share it (`deploy/images.mjs`).

Before 1.0, a minor version (0.**x**.0) may change contracts, configuration
or the registry; such changes are listed under **Changed** with what an
operator has to do. From 1.0, they need a major version.

## [Unreleased]

### Added

- Run a customer stack in the company network only — own certificate or
  Caddy's internal CA, its own mail server (SMTP in PS-03), and an install
  without internet from a bundle (`deploy/bundle.mjs`). See `docs/NETWORK.md`.
- MOD-04 collects supplier invoices from a mailbox (PS-05); a person enters
  each one or sets it aside.
- PS-15 Document Reading: supplier invoices read into fields, through PS-04.
- Contribution guidelines, security policy, code of conduct, governance, and
  issue and pull request templates.
- Online payment for shop orders and invoices through Stripe, with refunds in
  full or in part (PS-08, MOD-07, MOD-04), and shipping costs in the shop.
- Every Austrian and German VAT rate, 4.9 % included, in offers, orders,
  invoices and the shop.
- Payment files as pain.001.001.09, payment reversals, and credit notes that
  give back exactly the VAT charged.
- The company can bring customers, orders and documents into the portal
  (MOD-01), and erase a customer, a buyer or a former employee (MOD-01, 05, 07,
  11, 17). `deploy/export-subject.mjs` asks every platform service that knows
  people.
- Erase a requester with everything on their tickets (MOD-12, Settings), and the
  contact person of a supplier (MOD-03, MOD-06).
- Every module records who made which change, and shows it to those who manage
  it: the screen *Change log*, by person and date.
- Archived documents cannot be replaced or deleted in PS-06 before their
  retention period is over: issued invoices for 8 (DE), 7 (AT) or 10 years,
  documents in MOD-09 for the period of their class. The day can only move later.
- Every screen has an address: Back, reload and links to a record work.
- A notification, an inbox entry and a figure on a board open the record they
  are about, also after signing in first.
- `npm run typecheck` in every package.
- Every module in German and English: each reader chooses, the browser's language
  first. Mails and documents are in the company's (`DEFAULT_LANGUAGE`); an
  invoice keeps the one it was issued in. `node scripts/new-language.mjs` starts
  a further language. See `docs/LANGUAGES.md`.
- What the platform services write to people — briefing, alerts, security
  notices, INI letters, an agent's questions — in German or English:
  `deploy/provision.mjs --language de`. See `docs/LANGUAGES.md`.
- Every module answers what it holds about a person (`GET /api/subject-export`,
  the operator's token only), and `deploy/export-subject.mjs` collects report and
  files from the whole stack, naming whatever could not be asked. `--out` is a
  folder now. See `docs/SUBJECT-EXPORT.md`.
- Offboarding (MOD-05) asks for the last working day, today or ahead, and tells
  time tracking (MOD-11), which ends reminders, flexitime and leave with it. It
  takes the level `manage` there; `edit` was enough before.

### Changed

- The built-in connectors (web, browser, Microsoft 365) have to be **approved
  once more** in MOD-18: the names of their actions are now translated, and the
  approval covers the text they are translated from.
- Invoices, credit notes, dunning letters, offers, order confirmations and
  delivery notes carry the seller's name at the top instead of "0815" and
  "Standard business software". Documents already in the archive stay as sent.
- The license is now the GNU AGPL, version 3 or later, instead of MIT, so that
  the software and every version derived from it stay open. Running it, also
  commercially, needs nothing new. Whoever passes on a changed version, or
  lets others use one over a network, must offer them its source code under the
  same license. Copies received under MIT before this change keep that license.
- The images run on Node 26 instead of Node 22.
- **Stacks have to be provisioned again** (`deploy/provision.mjs`; it keeps
  what was filled in). New in `.env`: `IDENTITY_ORG` for the services, a token
  of its own for every module (`MODxx_PEER_TOKEN`, `PEER_CALLERS`) in place of
  one shared by all, and `STACK_OPERATOR_TOKEN` for exports.
- **Retention starts deleting** with the new defaults: messages and ended
  workflows after 365 days, the sign-in log after 180. Set the periods before
  updating if yours are longer.
- Containers run as `node`, not root: `docker compose exec -u node …`, and the
  mail server's CA goes to `certs/mail/ca.crt`. `stop_grace_period` is 30 s.
- An older build refuses a database a newer one has upgraded. Going back means
  restoring the backup, which is now all or nothing.
- A production start creates no demo accounts and refuses placeholder secrets.
- Prometheus 3 and newer Caddy and Alertmanager, by digest. Metrics and ticks
  are closed to the outside; `--admin-from` can close the admin screens, too.
- MOD-02's API answers amounts in cents.
- Cancelling a delivery note needs `manage`; cancelling a workflow needs a
  reason and a name.
- Times are shown in the reader's own time zone.
- The hand-kept `deploy/docker-compose.yml`, `Caddyfile` and `.env.example`
  are gone: a stack is generated by `deploy/provision.mjs`.

### Security

- The images take Alpine's published fixes when they are built, among them
  busybox (CVE-2026-124747).
- Sessions end when a person is disabled or loses a level; only shells of the
  stack sign people in.
- Payments, stock movements and histories cannot be rewritten: the database
  itself refuses.
- Input from outside is read in bounded time and unpacked up to a limit.
- An agent's write is carried out once, and never repeated blindly after an
  answer that got lost.

## [0.1.0]

The state of the repository before releases were tagged: 18 business modules,
15 platform services, the typed clients package and the provisioning in
`deploy/`.

[Unreleased]: https://github.com/Gnadi/0815software/commits/main
[0.1.0]: https://github.com/Gnadi/0815software/commits/main
