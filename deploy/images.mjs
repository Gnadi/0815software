#!/usr/bin/env node
/**
 * Release images: one per Platform Service and per Business Module, built by
 * CI (.github/workflows/images.yml) and pulled by a generated stack instead
 * of being built on the customer's machine — which then needs Docker and
 * nothing else: no checkout of this repository, no Node, no host paths.
 *
 *   node deploy/images.mjs matrix                 # CI: what to build, as JSON
 *   node deploy/images.mjs ref mod-04-invoice-billing 1.2.0
 *
 * The naming lives here and only here, so the workflow that pushes an image
 * and provision.mjs that writes `image:` cannot disagree about its name.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modules, services } from '../modules/registry.mjs';

/** Where the images live unless --image-registry says otherwise. */
export const DEFAULT_IMAGE_REGISTRY = 'ghcr.io/gnadi/0815software';

/** A release version: semver, as the git tag `v<version>` carries it. */
export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A registry path prefix, lowercase as every registry requires: host[:port]/path. */
export const REGISTRY = /^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/;

/**
 * "ghcr.io/gnadi/0815software" + "ps-01-identity" + "1.2.0" -> "ghcr.io/gnadi/0815software-ps-01-identity:1.2.0",
 * and "…:1.2.0@sha256:…" when the release's digests are given: a tag can be
 * pushed again, a digest names exactly the bytes that release published.
 */
/** @param {string} id @param {{ registry?: string, version: string, digests?: Record<string, string> | null }} release */
export function imageRef(id, { registry = DEFAULT_IMAGE_REGISTRY, version, digests = null }) {
  if (!REGISTRY.test(registry)) throw new Error(`image registry "${registry}" is not a lowercase host/path`);
  if (!VERSION.test(version)) throw new Error(`image version "${version}" is not a version like 1.2.0`);
  const tagged = `${registry}-${id}:${version}`;
  if (!digests) return tagged;
  const digest = digests[id];
  if (!digest) throw new Error(`the release's digest list has no image ${id}`);
  return `${tagged}@${digest}`;
}

export const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * What a stack runs of other publishers: repository → { ref: "name:version",
 * digest }, read from third-party.Dockerfile, where Dependabot keeps them.
 * @type {Map<string, { ref: string, digest: string }>}
 */
export const THIRD_PARTY = new Map(
  [...readFileSync(new URL('third-party.Dockerfile', import.meta.url), 'utf8').matchAll(/^FROM (\S+)/gm)].map(([, from]) => {
    const m = /^((\S+):[\w.-]+)@(sha256:[0-9a-f]{64})$/.exec(from);
    if (!m) throw new Error(`third-party.Dockerfile: "${from}" is not name:version@sha256:…`);
    return [m[2], { ref: m[1], digest: m[3] }];
  }),
);

/** "caddy:2.11.9-alpine@sha256:…" — or by version alone, for a stack that loads its images from a bundle (provision.mjs, offlineRelease). */
export function thirdPartyRef(repo, { byTag = false } = {}) {
  const image = THIRD_PARTY.get(repo);
  if (!image) throw new Error(`third-party.Dockerfile names no ${repo}`);
  return byTag ? image.ref : `${image.ref}@${image.digest}`;
}

/**
 * The digests of one release from the `images-<version>.json` CI writes
 * ({ version, images: [{ id, ref, digest }] }, digest as `docker inspect`
 * gives it: "<repository>@sha256:…"). Every entry must belong to this version
 * and registry — a list from another release, or for another registry, would
 * pin a stack to images it never asked for — and is returned as id → digest.
 */
export function releaseDigests(text, { version, registry = DEFAULT_IMAGE_REGISTRY }) {
  let release;
  try {
    release = JSON.parse(text);
  } catch {
    throw new Error('the digest list is not JSON — expected the images-<version>.json of a release');
  }
  if (!release || !Array.isArray(release.images)) throw new Error('the digest list has no "images" array');
  if (release.version !== version) throw new Error(`the digest list is for ${release.version}, not ${version}`);
  /** @type {Record<string, string>} */
  const digests = {};
  for (const entry of release.images) {
    const ref = imageRef(String(entry?.id), { registry, version });
    if (entry.ref !== ref) throw new Error(`digest list entry ${entry?.id}: ref ${entry?.ref} is not ${ref}`);
    const at = String(entry.digest ?? '').lastIndexOf('@');
    const repository = at < 0 ? null : entry.digest.slice(0, at);
    const digest = at < 0 ? String(entry.digest ?? '') : entry.digest.slice(at + 1);
    if (repository !== null && repository !== ref.slice(0, ref.lastIndexOf(':'))) {
      throw new Error(`digest list entry ${entry.id}: ${entry.digest} belongs to another repository`);
    }
    if (!DIGEST.test(digest)) throw new Error(`digest list entry ${entry.id}: "${entry.digest}" is not a sha256 digest`);
    digests[entry.id] = digest;
  }
  return digests;
}

/** The setup assistant's image (deploy/setup.Dockerfile): released with the stack it writes. */
export const SETUP_IMAGE = 'setup';

/** Every image a release consists of, with how to build it. */
export function buildMatrix() {
  return [
    ...services.map((s) => ({ id: s.id, dockerfile: 'deploy/Dockerfile', arg: `SERVICE=${s.id}` })),
    ...modules.map((m) => ({ id: m.id, dockerfile: 'deploy/module.Dockerfile', arg: `MODULE=${m.id}` })),
    // Same version as the images it points stacks at: setup 1.2.0 writes stacks on 1.2.0.
    { id: SETUP_IMAGE, dockerfile: 'deploy/setup.Dockerfile', arg: 'SETUP=1' },
  ];
}

function main([command, ...rest]) {
  if (command === 'matrix') return console.log(JSON.stringify({ include: buildMatrix() }));
  if (command === 'ref') return console.log(imageRef(rest[0], { version: rest[1], registry: rest[2] }));
  throw new Error('usage: node deploy/images.mjs matrix | ref <id> <version> [registry]');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`images: ${err.message}`);
    process.exit(1);
  }
}
