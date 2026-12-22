# Security policy

0815software handles invoices, bank data, payroll-adjacent records and other
personal data of small companies. We take reports seriously and thank everyone
who makes one responsibly.

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request.**

Report privately, by either:

- GitHub's [private vulnerability reporting](https://github.com/Gnadi/0815software/security/advisories/new), or
- email to **johannes@0815software.com**.

Please include what is affected (module or service, version or commit), how to
reproduce it, and what an attacker could do with it. A proof of concept helps;
please use your own test installation, never someone else's.

## What happens next

- We confirm receipt within **3 working days**.
- We assess the report and tell you our view, with a plan, within **10 working days**.
- We fix confirmed vulnerabilities in the latest release and publish a
  GitHub security advisory with the fix. With your permission we credit you.
- We ask you not to disclose the issue before the fix is released, or 90 days
  after your report, whichever comes first — and we will agree on a different
  date with you if a fix needs longer.

## Supported versions

The project is before 1.0. Security fixes go into the **latest release** and
`main`. Operators should update to the newest release; `deploy/stack-test.mjs`
tests the update from the previous release on every release.

## Scope

In scope: everything in this repository — modules, platform services, the
clients package, `deploy/` (provisioning, Caddy configuration, backups,
offline bundle) and the release images.

Out of scope: a customer's own server, network and configuration choices
outside what `deploy/` generates; findings that require an attacker who
already has `manage` access to the module in question; denial of service by
volume; reports from automated scanners without a demonstrated impact.

## For operators

How a stack is hardened, what leaves the network and how backups are
encrypted: [`docs/NETWORK.md`](./docs/NETWORK.md),
[`docs/BACKUP-RESTORE.md`](./docs/BACKUP-RESTORE.md),
[`docs/PII-MAP.md`](./docs/PII-MAP.md).
