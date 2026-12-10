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
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modules, services } from '../modules/registry.mjs';

/** Where the images live unless --image-registry says otherwise. */
export const DEFAULT_IMAGE_REGISTRY = 'ghcr.io/gnadi/0815software';

/** A release version: semver, as the git tag `v<version>` carries it. */
export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A registry path prefix, lowercase as every registry requires: host[:port]/path. */
export const REGISTRY = /^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/;

/** "ghcr.io/gnadi/0815software" + "ps-01-identity" + "1.2.0" -> "ghcr.io/gnadi/0815software-ps-01-identity:1.2.0" */
export function imageRef(id, { registry = DEFAULT_IMAGE_REGISTRY, version }) {
  if (!REGISTRY.test(registry)) throw new Error(`image registry "${registry}" is not a lowercase host/path`);
  if (!VERSION.test(version)) throw new Error(`image version "${version}" is not a version like 1.2.0`);
  return `${registry}-${id}:${version}`;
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
