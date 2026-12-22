# Contributing to 0815software

Thanks for helping. 0815software is standard business software for small
companies — invoicing, inventory, time tracking, CRM — that a company can run
on its own server. Contributions of every size are welcome: a typo, a failing
test case from a real invoice, a new module.

This page is for people. [`CLAUDE.md`](./CLAUDE.md) holds the same rules,
written for coding agents; where the two disagree, this page is wrong — please
say so.

## Before you start

- **Questions** go to [Discussions](https://github.com/Gnadi/0815software/discussions),
  not issues. See [SUPPORT.md](./SUPPORT.md).
- **Security problems** are never filed as issues. See [SECURITY.md](./SECURITY.md).
- **Bigger changes** — a new module, a new platform service, a new runtime
  dependency, a change to a contract in `docs/` — start as an issue, so we can
  agree on the shape before you write the code.
- Everyone here follows the [Code of Conduct](./CODE_OF_CONDUCT.md).

## How the repository works

Read the [README](./README.md) first. The short version:

- `modules/` holds **business modules** (`mod-NN-<slug>`): complete applications.
- `platform/` holds **platform services** (`ps-NN-<name>`): shared backend
  capabilities, plus `platform/clients` (one typed client per service).
- `deploy/` provisions a customer stack (Docker, Caddy) and guards the registry.
- Dependencies point one way: **modules → services → infrastructure**. A
  module reaches a service over HTTP through `@0815software/platform-clients`,
  never through its code or database.

There is **no root workspace**. Every package installs and tests on its own.

## Setting up

You need Node.js 22 (see [`.nvmrc`](./.nvmrc); `nvm use` picks it up) and git.
Docker is only needed for the stack, Caddy and SMTP checks.

```sh
# Always first: modules copy the clients package, dist included.
cd platform/clients && npm ci && npm run build

# Then the package you work on, e.g.
cd ../../modules/mod-04-invoice-billing && npm ci && npm test
npm run dev:api      # the API; npm run dev:web for the screens (see the module's README)
```

After changing `platform/clients`, rebuild it and run `npm ci` again in each
module you test — they hold a copy, not a link.

## What has to be true before a pull request

Run these in every package you touched:

```sh
npx tsc -p tsconfig.json --noEmit
npm test
```

If you touched `modules/registry.json`, a package's `server/config.ts`, a
copy-in file or anything in `deploy/`, also run the drift guards:

```sh
cd deploy && npm ci && npx vitest run
```

CI runs every package's suite on each pull request; it needs neither network
nor Docker. Separate workflows build the images and run the stack
(`stack.yml`), test PS-03 against a real mail server (`integration.yml`), and
scan dependencies and code (`security.yml`, `codeql.yml`).

### The rules that reviews hold you to

These come from [`CLAUDE.md`](./CLAUDE.md); the pull request template asks
for each.

1. **Each package stands alone.** Platform integration is opt-in: with the
   `*_URL` variables unset a module makes no outbound call, and a service
   outage never fails a local operation.
2. **Access levels come from one policy.** Every module grants
   `view`/`edit`/`manage` per person; `server/access.ts` is the only place a
   route's level is decided. See [`docs/ACCESS-LEVELS.md`](./docs/ACCESS-LEVELS.md).
3. **Derived, never stored.** Totals, balances, stock levels and deadlines are
   computed from their rows. Money is integer cents. History is append-only.
   Each module's README lists its invariants and the tests that pin them —
   keep that list true.
4. **Every write names the person** who made it, never a service account.
5. **Fail closed.** Bad configuration throws at start-up; production refuses
   default secrets.
6. **No new runtime dependency** without a written reason. Servers use
   `express`, `better-sqlite3` and Node built-ins; clients React and Vite.
7. **Domain law comes with its source.** E-invoicing, SEPA, EBICS and tax code
   is tested against the published schema or reference vectors, not against
   output that merely looks right.

### Copy-in files

Some files are identical in every module apart from the module number
(`server/auth.ts`, `guard.ts`, `mcp.ts`, `src/access.tsx`, …). Change them in
MOD-03 only, then run `node scripts/new-module.mjs --sync` to rewrite every
copy, and run each suite. `deploy/test/new-module.test.ts` fails otherwise.

## Adding a module

First ask whether it is a module at all. Absences, flexitime and project
planning all went into MOD-11 rather than modules of their own. Open an issue
with the "Module proposal" template; the generator also checks the topic
against every existing module and refuses while one covers it.

```sh
node scripts/new-module.mjs --n 19 --slug appointments \
  --title "Appointment Booking" --label Appointments --description "…" --register
```

It writes a working module with green tests and prints the manual steps that
remain. Details: [`docs/PROVISIONING.md`](./docs/PROVISIONING.md).

## Style

- TypeScript strict, ESM, `.js` suffixes on relative imports in server code.
- Comments explain **why** — the failure a line prevents — not what it does.
- Errors are `{ error, details? }`: 422 validation, 401 no session, 403 level
  too low, 404 not found (also for another tenant's data), 409 state conflict.
- English for code, comments, docs, issues and pull requests. Terms of German
  or Austrian law (E-Rechnung, GoBD, Umsatzsteuer-Voranmeldung) stay as they are.
- Your editor picks up [`.editorconfig`](./.editorconfig); git normalises
  line endings through [`.gitattributes`](./.gitattributes).

## Commits and pull requests

- One topic per pull request. Small is easier to review than complete.
- Commit subject in the imperative, saying what changes for the reader
  ("Give every module per-person access levels"); the body explains why.
- Fill in the pull request template. Link the issue it resolves.
- Add a line to [`CHANGELOG.md`](./CHANGELOG.md) under *Unreleased* when
  operators or users of a module will notice the change.

### Sign your commits off (DCO)

Every commit carries a `Signed-off-by` line with your real name and email:

```sh
git commit -s -m "Fix the VAT rounding of credit notes"
```

With it you confirm the [Developer Certificate of Origin](https://developercertificate.org/):
that you wrote the change, or otherwise have the right to submit it under the
project's MIT license. You keep the copyright of your contribution. Forgot it?
`git commit --amend -s` for the last commit, `git rebase --signoff main` for
several.

## Good first contributions

Issues labelled [`good first issue`](https://github.com/Gnadi/0815software/labels/good%20first%20issue)
are small and well described. Test cases from real-world documents (with
personal data removed) are always valuable — especially e-invoices and bank
statements that one of the modules reads wrongly.

## License

By contributing you agree that your contribution is licensed under the
[MIT License](./LICENSE), like the rest of the project.
