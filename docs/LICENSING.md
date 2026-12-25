# Licences of what is not ours

The code of this repository is under the
[GNU Affero General Public License](../LICENSE), version 3 or later. This page
covers the rest: what a release image carries from others, what handing it on
asks of you, and the schemas the tests check against. It describes; it is not
legal advice.

## In a release image

Every image holds `/THIRD-PARTY-NOTICES.txt`, written while the image is built
by [`deploy/lib/notices.mjs`](../deploy/lib/notices.mjs) from what is really in
it — never a list kept by hand:

- every Alpine package with version and licence, and for the GPL, LGPL and MPL
  ones the exact build recipe (aports commit) their source comes from;
- Node.js, with its licence file;
- every npm package with the licence text it ships;
- the packages inside the browser bundle (React and others). The same text is
  served by the module at `/THIRD-PARTY-LICENSES.md`, because the browser is
  handed a copy too;
- the fonts of MOD-04 (SIL Open Font License).

```sh
docker run --rm --entrypoint cat <image> /THIRD-PARTY-NOTICES.txt
```

## Handing images on

Our own code asks for something too: whoever passes on a **changed** version, or
lets others use one over a network, offers them its source under the same
licence. For an unchanged image the repository named in the notices is that
source, at the tag of the release.

Pulling an image from the registry copies it from whoever runs the registry.
Giving someone an [offline bundle](./NETWORK.md#installing-without-internet)
is different: **you** pass busybox and other GPL programs on. The bundle names
what it carries in `LICENSES.txt`. What stays with you:

- leave `LICENSES.txt` and the notices in the images in place;
- help the recipient to the source of the GPL parts if they ask. GPL-2.0
  (section 3) wants the source itself with the copy, or a written offer valid
  for three years; `LICENSES.txt` carries that offer in your name. Alpine keeps
  the sources of its releases, but the duty is yours, not Alpine's: whoever
  hands on many bundles should keep a copy of the sources the notices name.

An image of another publisher that `deploy/bundle.mjs` cannot name
(`THIRD_PARTY_IMAGES`) is refused, so a new one cannot slip in unnamed.

## Schemas and samples in the tests

Rule 7 of [CLAUDE.md](../CLAUDE.md) asks for tests against the published
schema. Those schemas are other publishers' documents. They are kept
unmodified, are read by tests only, and are in no image: `.dockerignore` keeps
every `test/` directory out of the build.

| Files | Publisher | Terms found (December 2026) |
| --- | --- | --- |
| PS-12 `ebics_*.xsd`, `pain.002.001.03-hac.xsd`, `fixtures/hac/` | EBICS SC | The [download terms](https://www.ebics.org/en/technical-information/ebics-specification) grant a non-exclusive licence, without the right to sublicense, to download and reproduce; no modified versions |
| PS-12 `xmldsig-core-schema.xsd` | W3C | W3C Software License, in the file |
| PS-12 `camt.053.*`, MOD-04 `pain.001.001.03.xsd`, `pain.001.001.09.xsd` | ISO 20022 | The [ISO 20022](https://www.iso20022.org/about-iso-20022) rights policy: rights stay with the organisation that submitted a message, which grants others a non-exclusive, royalty-free licence to use what is published |
| PS-12 `austrian/`, `EBICS.CIM.Response.V.1.0.xsd`, MOD-04 `pain.001.001.03-austrian*.xsd`, `RB7.*_codelists.xsd` | STUZZA / PSA (`zv.psa.at`) | **Not stated** in the files, nor found on the download page |
| MOD-04 `cii-en16931/` | FeRD (ZUGFeRD / Factur-X), after UN/CEFACT | Free download; **not stated** in the files. Others who repackage them name Apache-2.0, which we have not confirmed with FeRD |
| MOD-04 `ebinterface-6p1/` | AUSTRIAPRO | Public repository, **no licence file** |
| MOD-08 `ecma-376/` | Ecma International | Free download; Ecma's [software policy](https://www.ecma-international.org/policies/by-ipr/ecma-international-policy-on-submission-inclusion-and-licensing-of-software/) puts software in its standards under a BSD-style licence — **not stated** for these files |
| PS-15 `fixtures/en16931/` | European Commission | EUPL 1.2, in each file |

"Not stated" means exactly that: free to download, no written permission to
republish found. If a publisher objects, take the files out of the repository
and fetch them from the publisher before the tests that read them run.
