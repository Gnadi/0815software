# Documentation

What is where. Each module and service also has a README of its own, with its
invariants, API and what is out of scope.

Some documents are in German; they are being translated as they are next
revised (new documents are written in English, see
[CONTRIBUTING.md](../CONTRIBUTING.md#style)).

## Contracts — what a module or service must do

Changing one of these binds every module: issue first (see
[GOVERNANCE.md](../GOVERNANCE.md)).

| Document | Covers |
| --- | --- |
| [ACCESS-LEVELS](./ACCESS-LEVELS.md) | Users, `view` / `edit` / `manage` per module, how routes are checked |
| [SHELL-CONTRACT](./SHELL-CONTRACT.md) | `/api/summary`, dashboards, handoff between modules |
| [MCP-CONTRACT](./MCP-CONTRACT.md) | What every module offers AI assistants over `/mcp` |
| [REPORTING-CONTRACT](./REPORTING-CONTRACT.md) | The `report_*` views reporting reads |
| [CUSTOMER-MASTER-DATA](./CUSTOMER-MASTER-DATA.md) | Where a customer lives (PS-11) and how modules refer to it |

## Running a customer stack

| Document | Covers |
| --- | --- |
| [DEPLOYMENT-MODEL](./DEPLOYMENT-MODEL.md) | One platform stack per customer |
| [PROVISIONING](./PROVISIONING.md) | From a module selection to a running stack; adding a module |
| [NETWORK](./NETWORK.md) | Internet or company network only, certificates, what leaves the network |
| [BACKUP-RESTORE](./BACKUP-RESTORE.md) | Backups, off-host targets, restore |
| [SERVER-SIZING](./SERVER-SIZING.md) | Server size for a customer (German) |
| [LOCAL-AI](./LOCAL-AI.md) | AI on the customer's own server (German) |
| [LICENSING](./LICENSING.md) | Third-party software and documents: what the images carry, what handing them on asks |
| [PII-MAP](./PII-MAP.md) | What personal data lives where, retention |
| [VERFAHRENSDOKUMENTATION](./VERFAHRENSDOKUMENTATION.md) | Procedure documentation for a tax audit: what the stack writes, and the template for the company's half (German) |

## Domain

| Document | Covers |
| --- | --- |
| [E-RECHNUNG](./E-RECHNUNG.md) | XRechnung, ZUGFeRD, ebInterface, DATEV and BMD in MOD-04 |
| [E-RECHNUNG-REVIEW](./E-RECHNUNG-REVIEW.md) | Review of MOD-04's e-invoices and gaps in the standards (German) |

## Plans, research and reviews

Background for decisions already taken or still open. Useful to understand
why something is the way it is; not a promise.

| Document | Covers |
| --- | --- |
| [ODOO-GAP-ANALYSIS](./ODOO-GAP-ANALYSIS.md) | Gaps against Odoo, the module roadmap (German) |
| [AI-AGENTS-PLAN](./AI-AGENTS-PLAN.md), [AI-AGENTS-RESEARCH](./AI-AGENTS-RESEARCH.md), [AI-AGENTS-BROWSER](./AI-AGENTS-BROWSER.md) | MOD-18 AI agents (German) |
| [MCP-SERVER-PLAN](./MCP-SERVER-PLAN.md) | 0815software as an MCP server (German) |
| [MOBILE-PLAN](./MOBILE-PLAN.md), [NOTIFICATIONS-PLAN](./NOTIFICATIONS-PLAN.md) | Mobile use, push and badge (German) |
| [PLATFORM-READINESS](./PLATFORM-READINESS.md), [PLATFORM-SERVICE-OPPORTUNITIES](./PLATFORM-SERVICE-OPPORTUNITIES.md) | Platform services review and candidates |
| [TEST-PLAN-PLATFORM](./TEST-PLAN-PLATFORM.md), [TEST-PLAN-PS-12](./TEST-PLAN-PS-12.md) | Test plans |
| [ANALYSIS](./ANALYSIS.md) | Site analysis and feature ideas |
