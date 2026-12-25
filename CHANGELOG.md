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
- PS-15 Document Reading: supplier invoices read into fields, through PS-04.
- Contribution guidelines, security policy, code of conduct, governance, and
  issue and pull request templates.

### Changed

- The license is now the GNU AGPL, version 3 or later, instead of MIT, so that
  the software and every version derived from it stay open. Running it, also
  commercially, needs nothing new. Whoever passes on a changed version, or
  lets others use one over a network, must offer them its source code under the
  same license. Copies received under MIT before this change keep that license.
- The images run on Node 26 instead of Node 22.

### Security

- The images take Alpine's published fixes when they are built, among them
  busybox (CVE-2026-124747).

## [0.1.0]

The state of the repository before releases were tagged: 18 business modules,
15 platform services, the typed clients package and the provisioning in
`deploy/`.

[Unreleased]: https://github.com/Gnadi/0815software/commits/main
[0.1.0]: https://github.com/Gnadi/0815software/commits/main
