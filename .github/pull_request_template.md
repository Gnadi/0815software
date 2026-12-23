<!-- Thanks! Link the issue this resolves, and say what changes for the reader. -->

## What and why

Resolves #

## How it was tested

<!-- Which suites you ran, and anything you checked by hand. -->

## Checklist

- [ ] `npx tsc -p tsconfig.json --noEmit` and `npm test` pass in every package I touched
- [ ] Registry, `server/config.ts`, copy-ins or `deploy/` touched → `cd deploy && npx vitest run` passes
- [ ] Copy-in file changed in MOD-03 and synced with `node scripts/new-module.mjs --sync`, or none changed
- [ ] New routes get their level from `server/access.ts`; screens hide what the level forbids
- [ ] Every write names the person (`actorOf`); nothing derived is stored; money in integer cents
- [ ] The module README's invariants, API and *Out of scope* are still true
- [ ] No new runtime dependency, or the reason is written down
- [ ] Domain law (tax, e-invoicing, SEPA …) is tested against its published source
- [ ] `CHANGELOG.md` updated under *Unreleased*, if operators or users will notice
- [ ] I wrote this change or may submit it under the AGPL-3.0-or-later license ([DCO](https://developercertificate.org/), see CONTRIBUTING.md) — to be ticked by a person
