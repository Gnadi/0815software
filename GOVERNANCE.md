# Governance

How decisions are made in 0815software, written down so that nobody has to
guess.

## Roles

- **Contributors** — everyone who opens an issue, reviews, answers a
  discussion or sends a pull request.
- **Maintainers** — can merge pull requests and cut releases. Listed in
  [`.github/CODEOWNERS`](./.github/CODEOWNERS), which also says who reviews
  which part of the repository.
- **Lead maintainer** — Johannes Gnadlinger ([@Gnadi](https://github.com/Gnadi)),
  who started the project. Has the final word where maintainers do not agree,
  and owns the repository settings, the release keys and the project domain.

## How decisions are made

- **Everyday changes** — fixes, tests, documentation, features inside an
  existing module — are decided in the pull request: one maintainer's approval
  and green checks are enough.
- **Changes that bind others** need an issue first and agreement there before
  the pull request is merged:
  - a new module or platform service (see "Is it a module at all?" in
    [CONTRIBUTING.md](./CONTRIBUTING.md#adding-a-module));
  - a new runtime dependency;
  - a change to a contract in `docs/` (`SHELL-CONTRACT`, `MCP-CONTRACT`,
    `ACCESS-LEVELS`, `REPORTING-CONTRACT`, `CUSTOMER-MASTER-DATA`) or to
    `modules/registry.json`'s schema;
  - anything that changes what an existing customer stack does on update.
- We look for consensus. Where there is none after a fair discussion, the lead
  maintainer decides and writes down why in the issue.

## Becoming a maintainer

Someone who has contributed well-reviewed changes over a period of time, and
reviews others' work, can be invited by the maintainers — or ask. Maintainers
may own a single module or service. A maintainer who has been inactive for a
year is moved to an "emeritus" list, with thanks, and can come back any time.

## Contributions and copyright

Contributions are licensed under the project's
[AGPL, version 3 or later](./LICENSE)
("inbound = outbound"). Contributors keep their copyright and confirm their
right to contribute once per pull request, under the
[Developer Certificate of Origin](https://developercertificate.org/) — see
[CONTRIBUTING.md](./CONTRIBUTING.md#confirm-the-origin-of-your-change-dco). There is no
contributor license agreement.

## The name

"0815software" names this project. Forks are welcome under the AGPL,
but please give a fork that is distributed or offered to customers a name of
its own, so that people can tell which software they run. Service providers
who install and operate unmodified 0815software for customers may say so.

## Changing this document

Like a contract change: an issue first, then a pull request.
