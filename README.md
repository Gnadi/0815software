# 0815software

Standard business software — CRUD apps, dashboards, storefronts, internal
tools — built to be boring, AGPL-licensed, and free. The codebase is
organized into **two independent catalogs**:

1. **[Business Modules](./modules/README.md)** — complete, customer-facing
   applications that solve an end-user problem on their own.
2. **[Platform Services](./platform/README.md)** — shared backend services
   that provide reusable capabilities consumed by modules over APIs.

## Architecture

```
Business Modules   →   customer-facing applications
        ↓
Platform Services  →   reusable backend capabilities
        ↓
Infrastructure     →   databases, queues, hosting
```

- **Modules are customer-facing applications.** Each solves a concrete
  business problem end to end and can be installed and run on its own.
- **Platform Services are reusable backend capabilities.** Each does one
  cross-cutting job — identity, automation, notifications, AI,
  integrations — and exposes it over an API.
- **Modules may depend on multiple Platform Services.** A module composes
  the services it needs rather than reimplementing them.
- **Platform Services never depend on Business Modules.** Dependencies
  point strictly downward: modules → services → infrastructure.

### Dependency direction

Modules depend on services; services depend on infrastructure and possibly
on each other; nothing points back up.

```mermaid
graph TD
    subgraph Modules["Business Modules"]
        CRM[CRM Lite]
        Billing[Invoice & Billing]
        Support[Support Tickets]
        Storefront[Storefront]
    end

    subgraph Services["Platform Services"]
        Identity[PS-01 Identity]
        Workflow[PS-02 Workflow Engine]
        Notifications[PS-03 Notification Hub]
        AI[PS-04 AI Platform]
        Integrations[PS-05 Integration Hub]
    end

    CRM --> Identity
    CRM --> AI
    CRM --> Notifications

    Billing --> Identity
    Billing --> Workflow
    Billing --> Notifications
    Billing --> Integrations

    Support --> Identity
    Support --> AI
    Support --> Workflow
    Support --> Notifications

    Storefront --> Identity
    Storefront --> Integrations
    Storefront --> Notifications

    Services --> Infrastructure[(Infrastructure)]
```

## Repository layout

```
/
├── modules/     Business Modules — customer-facing applications
│   └── registry.json   the machine-readable catalogue both sides derive from
├── platform/    Platform Services — shared backend capabilities
├── deploy/      Provisioning: a module selection → a customer deployment
├── demo/        The clickable demo and its headless end-to-end run
└── README.md
```

- [`modules/`](./modules/README.md) — the Business
  Modules, each a self-contained application with its own `package.json`,
  `LICENSE` and README, plus
  [`registry.json`](./modules/registry.json): the machine-readable description
  of every module and service that the marketing catalogue, the demos and the
  provisioning script all derive from.
- [`platform/`](./platform/README.md) — the Platform Services (PS-01
  Identity, PS-02 Workflow Engine, PS-03 Notification Hub, PS-04 AI Platform,
  PS-05 Integration Hub, PS-06 File Storage, PS-07 Audit Log, PS-08 Payments,
  PS-09 Search, PS-10 Number, PS-11 Customers, PS-12 Banking, PS-13 Browser,
  PS-14 Local Models, PS-15 Document Reading) and the shared
  [`clients`](./platform/clients) package. Implemented as backend-only APIs
  (Express 5 + SQLite + tests), each self-contained on its own port. All
  modules are wired in, opt-in and best-effort: a module with no
  service URLs configured still runs standalone.
- [`deploy/`](./deploy/README.md) — `node deploy/setup.mjs` opens the setup
  assistant: a wizard in the browser that configures, generates, backs up,
  checks and starts a customer stack by clicking. Underneath, `provision.mjs` turns a customer's module
  selection into a ready-to-run stack (compose file, generated secrets, Caddy
  TLS, manifest), and `smoke-stack.mjs` boots that exact stack locally to prove
  it works. See [`docs/PROVISIONING.md`](./docs/PROVISIONING.md).

## Working in this repository

Every package installs and tests on its own (`npm ci && npm test` inside it).
There is one ordering rule, and it will bite you if you skip it:

> **Build `platform/clients` before installing any module.**
>
> ```sh
> cd platform/clients && npm ci && npm run build
> cd ../../modules/mod-04-invoice-billing && npm ci && npm test
> ```

Every module depends on `@0815software/platform-clients` through a `file:`
link, and npm **copies** a `file:` dependency rather than symlinking it. A module
installed before the clients package has been built therefore gets a copy with no
`dist/`, and its suite fails with:

```
Failed to resolve entry for package "@0815software/platform-clients".
```

The fix is to build the clients package and reinstall the module (`rm -rf
node_modules/@0815software && npm ci`). `deploy/module.Dockerfile` encodes the
same order, and [`.github/workflows/test.yml`](./.github/workflows/test.yml)
does too.

`deploy/` needs no root install — it is self-contained on purpose, so the
registry drift guard runs in a bare checkout:

```sh
cd deploy && npm ci && npm test
```

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for how
to set up, what a pull request needs and how commits are signed off. Questions
go to [Discussions](https://github.com/Gnadi/0815software/discussions)
([SUPPORT.md](./SUPPORT.md)), security problems never into a public issue
([SECURITY.md](./SECURITY.md)). How decisions are made:
[GOVERNANCE.md](./GOVERNANCE.md). Everyone follows the
[Code of Conduct](./CODE_OF_CONDUCT.md). What changed between releases:
[CHANGELOG.md](./CHANGELOG.md). An index of the documentation:
[docs/README.md](./docs/README.md).

## License

Copyright (C) 2026 Johannes Gnadlinger

0815software is free software under the GNU Affero General Public License,
version 3 or (at your option) any later version (`AGPL-3.0-or-later`) — see
[LICENSE](./LICENSE). You may use, study, change, sell and share it. Whoever
passes on a changed version, or lets others use one over a network, must offer
them its source code under the same license. Fonts, models and packages by
others keep their own licenses. What the images
carry from them, and the schemas used in tests:
[docs/LICENSING.md](./docs/LICENSING.md).
