#!/usr/bin/env node
/**
 * Offline bundles: everything a stack generated with `--offline` needs from
 * the internet, packed on a machine that has it, carried to a host that has
 * not (docs/NETWORK.md, "Installing without internet").
 *
 *   node deploy/bundle.mjs create --stack <stack folder> [--out <dir>] [--force] [--no-pull]
 *
 * The bundle is a folder:
 *
 *   images.tar    every image the stack names, one `docker save` (layers once)
 *   model.tar     the local model's weights, when the stack runs one
 *   images.txt    the image references, one per line
 *   bundle.json   what is in it, for which release and stack
 *   LICENSES.txt  whose software this is, and where its source is
 *   SHA256SUMS    `sha256sum -c` format, over every file above
 *   load.sh       on the offline host: checks, loads, puts the model in place
 *
 * The offline host needs Docker and a POSIX shell, nothing else — load.sh uses
 * sha256sum (or shasum), grep and docker. The bundle trusts nothing it did not
 * check: a pinned release image is pulled by its digest, so the registry
 * cannot hand out other bytes under the tag; the model is checked against the
 * digest in PS-14's catalogue; and load.sh refuses a file whose checksum
 * changed on the way, before it loads anything.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageRef, SETUP_IMAGE, THIRD_PARTY } from './images.mjs';
import { ENGINE_DIGEST, ENGINE_IMAGE, LOCAL_MODELS } from './local-models.mjs';
import { ENGINE_NAME } from './provision.mjs';

export const BUNDLE_FORMAT = 1;
export const FILES = { images: 'images.tar', model: 'model.tar', list: 'images.txt', meta: 'bundle.json', sums: 'SHA256SUMS', loader: 'load.sh', licences: 'LICENSES.txt' };

export class BundleError extends Error {}
const fail = (message) => {
  throw new BundleError(message);
};

/**
 * Runs docker. Replaced in tests, which have no daemon: every call the bundle
 * makes goes through here, so a test sees exactly what would have run.
 * @typedef {(args: string[], opts?: { capture?: boolean }) => string} Docker
 */
/** @type {Docker} */
export const realDocker = (args, { capture = false } = {}) => {
  const res = spawnSync('docker', args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  if (res.error) fail(`docker could not be started: ${res.error.message}`);
  if (res.status !== 0) fail(`docker ${args.slice(0, 2).join(' ')} failed${capture && res.stderr ? `: ${res.stderr.trim().slice(0, 500)}` : ''}`);
  return capture ? res.stdout : '';
};

/**
 * The images a generated stack runs: every `image:` of its compose file (the
 * monitoring profile's included — switching monitoring on later must not need
 * the internet), and the setup image backup.sh runs backups with.
 */
export function imagesOfStack(stackDir) {
  const compose = readFileSync(join(stackDir, 'docker-compose.yml'), 'utf8');
  const refs = [...compose.matchAll(/^\s+image:\s*"?([^"\s]+)"?\s*$/gm)].map((m) => m[1]);
  const backup = join(stackDir, 'backup.sh');
  if (existsSync(backup)) {
    const ref = /^IMAGE='([^']+)'$/m.exec(readFileSync(backup, 'utf8'))?.[1];
    if (ref) refs.push(ref);
  }
  return [...new Set(refs)].sort();
}

/**
 * The digest each reference is pinned to: other publishers' images always
 * (third-party.Dockerfile), ours from the manifest's release, by name:
 * `<registry>-<id>:<version>`.
 */
function pinsOf(manifest) {
  const images = manifest.images;
  /** @type {Map<string, string>} */
  const pins = new Map([...THIRD_PARTY.values()].map(({ ref, digest }) => [ref, digest]));
  pins.set(ENGINE_IMAGE, ENGINE_DIGEST);
  for (const [id, digest] of Object.entries(images?.digests ?? {})) pins.set(imageRef(id, { registry: images.registry, version: images.version }), digest);
  return pins;
}

export function sha256Hex(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolvePromise(hash.digest('hex')));
  });
}

/**
 * The model's weights, downloaded by the engine itself — the same program,
 * the same version that will run them — into a scratch volume, checked
 * against the catalogue and packed as the tree the engine keeps under
 * /root/.ollama. Nothing of the scratch container is left behind.
 */
export function packModel(docker, model, outDir, tag) {
  const volume = `0815-bundle-${tag}`;
  const container = `0815-bundle-${tag}`;
  docker(['volume', 'create', volume], { capture: true });
  try {
    docker(['run', '-d', '--name', container, '-v', `${volume}:/root/.ollama`, ENGINE_IMAGE], { capture: true });
    try {
      // The engine needs a moment before it takes commands; `ollama list` answers once it does.
      let ready = false;
      for (let i = 0; i < 30 && !ready; i++) {
        try {
          docker(['exec', container, 'ollama', 'list'], { capture: true });
          ready = true;
        } catch {
          spawnSync('sleep', ['1']);
        }
      }
      if (!ready) fail('the engine did not start in the scratch container');
      docker(['exec', container, 'ollama', 'pull', model.engineModel]);
      // `ollama list` shows the first 12 characters of the digest PS-14
      // checks in full; PS-14 checks the whole digest again on the host.
      const listing = docker(['exec', container, 'ollama', 'list'], { capture: true });
      const line = listing.split('\n').find((l) => l.trim().startsWith(`${model.engineModel} `) || l.trim().startsWith(`${model.engineModel}\t`));
      const shown = line?.trim().split(/\s+/)[1];
      const expected = model.digest.replace(/^sha256:/, '').slice(0, 12);
      if (shown !== expected) fail(`the engine downloaded ${model.engineModel} as ${shown ?? 'nothing'}, not the version PS-14's catalogue pins (${expected}…) — the catalogue and the engine registry disagree; nothing was packed`);
    } finally {
      docker(['rm', '-f', container], { capture: true });
    }
    docker(['run', '--rm', '--network', 'none', '-v', `${volume}:/root/.ollama:ro`, '-v', `${resolve(outDir)}:/out`, '--entrypoint', 'tar', ENGINE_IMAGE, '-cf', `/out/${FILES.model}`, '-C', '/root/.ollama', 'models']);
  } finally {
    docker(['volume', 'rm', '-f', volume], { capture: true });
  }
}

/**
 * Packs the bundle for one stack. Refuses a stack that would still pull, or
 * build, at the customer's: a bundle for it would be carried in and then not
 * be used.
 * With `pull: false` the release's own images must already be on this machine
 * (built here, as the release test does): each is checked to exist and, when
 * pinned, to carry the pinned digest. Other images (Caddy, Prometheus, the
 * engine) are pulled as usual — nothing here builds them.
 * @param {{ stack: string, out: string, force?: boolean, pull?: boolean, docker?: Docker, now?: () => Date }} opts
 */
export async function createBundle({ stack, out, force = false, pull = true, docker = realDocker, now = () => new Date() }) {
  const stackDir = resolve(stack);
  const manifestPath = join(stackDir, 'manifest.json');
  if (!existsSync(manifestPath)) fail(`${stackDir} is no generated stack: it has no manifest.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest.images) fail('this stack builds its images from a checkout — an offline host cannot (npm needs the internet). Re-provision with --image-version <release> --offline');
  if (manifest.offline !== true) fail('this stack pulls its images itself. Re-provision it with --offline (and --force --keep-secrets), so compose uses the loaded images and never reaches for a registry');

  const outDir = resolve(out);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    if (!force) fail(`${outDir} is not empty — pass --force to replace the bundle in it`);
    for (const name of Object.values(FILES)) rmSync(join(outDir, name), { force: true });
  }
  mkdirSync(outDir, { recursive: true });

  const refs = imagesOfStack(stackDir);
  const pins = pinsOf(manifest);
  const images = [];
  const release = `${manifest.images.registry}-`;
  for (const ref of refs) {
    const digest = pins.get(ref);
    if (!pull && ref.startsWith(release)) {
      const repoDigests = docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', ref], { capture: true });
      const repo = ref.slice(0, ref.lastIndexOf(':'));
      if (digest && !repoDigests.includes(`${repo}@${digest}`)) fail(`${ref} on this machine is not the pinned ${digest} — pull it, or bundle without --no-pull`);
    } else if (digest) {
      // By digest: what CI tested, whatever the tag points at today. Tagged
      // afterwards, because the compose file of an offline stack names the tag.
      const repo = ref.slice(0, ref.lastIndexOf(':'));
      docker(['pull', `${repo}@${digest}`]);
      docker(['tag', `${repo}@${digest}`, ref], { capture: true });
    } else {
      docker(['pull', ref]);
    }
    images.push({ ref, ...(digest ? { digest } : {}) });
  }
  docker(['save', '-o', join(outDir, FILES.images), ...refs]);

  let model = null;
  if (manifest.localModel) {
    const entry = LOCAL_MODELS.find((m) => m.id === manifest.localModel.id);
    if (!entry) fail(`the stack runs local model "${manifest.localModel.id}", which this checkout's catalogue does not know — bundle it from the checkout of the stack's release`);
    packModel(docker, entry, outDir, now().getTime().toString(36));
    model = { id: entry.id, engineModel: entry.engineModel, digest: entry.digest, service: ENGINE_NAME, licence: entry.licence, licenceUrl: entry.licenceUrl };
  }

  writeFileSync(join(outDir, FILES.list), `${refs.join('\n')}\n`);
  const meta = {
    format: BUNDLE_FORMAT,
    created: now().toISOString(),
    customer: manifest.customer,
    release: { version: manifest.images.version, registry: manifest.images.registry, pinned: Boolean(manifest.images.digests) },
    images,
    model,
  };
  writeFileSync(join(outDir, FILES.meta), `${JSON.stringify(meta, null, 2)}\n`);
  writeFileSync(join(outDir, FILES.loader), renderLoadScript(meta));
  chmodSync(join(outDir, FILES.loader), 0o755);

  writeFileSync(join(outDir, FILES.licences), renderLicences(refs, release, model));

  const summed = [FILES.images, ...(model ? [FILES.model] : []), FILES.list, FILES.meta, FILES.loader, FILES.licences];
  const lines = [];
  for (const name of summed) lines.push(`${await sha256Hex(join(outDir, name))}  ${name}`);
  writeFileSync(join(outDir, FILES.sums), `${lines.join('\n')}\n`);
  return { dir: outDir, meta, files: [...summed, FILES.sums] };
}

/** The images of others a stack may name, by repository: licence and source. */
export const THIRD_PARTY_IMAGES = {
  caddy: ['Caddy, Apache-2.0', 'https://github.com/caddyserver/caddy'],
  'curlimages/curl': ['curl, curl licence (MIT-like)', 'https://github.com/curl/curl'],
  'prom/prometheus': ['Prometheus, Apache-2.0', 'https://github.com/prometheus/prometheus'],
  'prom/alertmanager': ['Alertmanager, Apache-2.0', 'https://github.com/prometheus/alertmanager'],
  'prom/blackbox-exporter': ['Blackbox exporter, Apache-2.0', 'https://github.com/prometheus/blackbox_exporter'],
  'prom/node-exporter': ['Node exporter, Apache-2.0', 'https://github.com/prometheus/node_exporter'],
  'ollama/ollama': ['Ollama, MIT', 'https://github.com/ollama/ollama'],
};

/**
 * A bundle is handed over, not pulled: whoever carries it in passes other
 * people's software on, and this says whose. An image it cannot name is an
 * error here rather than a gap at the customer's.
 */
export function renderLicences(refs, release, model) {
  const ours = refs.filter((r) => r.startsWith(release));
  const others = refs.filter((r) => !r.startsWith(release)).map((ref) => {
    const repo = ref.replace(/^docker\.io\//, '').replace(/@.*$/, '').replace(/:[^/:]*$/, '');
    const known = THIRD_PARTY_IMAGES[repo];
    if (!known) fail(`${ref} has no entry in THIRD_PARTY_IMAGES (deploy/bundle.mjs) — name its licence before it is passed on`);
    return `${ref}\n    ${known[0]} — source: ${known[1]}`;
  });
  return `Licences of what this bundle carries

0815software images (AGPL-3.0-or-later; source: https://github.com/Gnadi/0815software):
${ours.map((r) => `  ${r}`).join('\n')}

Each of them also holds the work of others — Alpine Linux with GPL programs such
as busybox, Node.js, npm packages. The list, the licence texts and where the
source is are inside the image:

  docker run --rm --entrypoint cat <image> /THIRD-PARTY-NOTICES.txt

Images of other publishers, unchanged:
${others.map((r) => `  ${r}`).join('\n')}

These too are built on a Linux distribution (Alpine, or for Ollama Ubuntu) whose
GPL parts carry a right to their source: https://gitlab.alpinelinux.org/alpine/aports
and https://launchpad.net/ubuntu hold it.
${model ? `\nThe model ${model.engineModel}: ${model.licence} — ${model.licenceUrl}\n` : ''}
Whoever hands this bundle on passes these programs on too, and takes over what
their licences ask: leave this file and the notices in the images in place. For
the GPL parts the recipient is owed the source — with the bundle, or on request
for three years at no more than the cost of copying it (GPL-2.0, section 3).
`;
}

/**
 * The loader for the offline host. POSIX sh, because that host may have
 * nothing but Docker. It changes nothing until every check passed: checksums
 * first, then that the bundle covers every image the stack's compose file
 * names (a stack re-provisioned with another module after the bundle was made
 * would otherwise fail at `up`, one image at a time), and only then `docker
 * load`. The model goes into the engine's volume through the stack's own
 * compose definition, so the volume is the one compose created and labelled.
 */
export function renderLoadScript(meta) {
  return `#!/bin/sh
# GENERATED by deploy/bundle.mjs on ${meta.created} — the offline bundle of
# ${meta.customer}, release ${meta.release.version}.
#
#   ./load.sh <stack folder>       (default: the folder this bundle lies in)
#
# Checks every file against SHA256SUMS, checks the bundle covers every image
# the stack names, loads the images${meta.model ? ' and puts the model into its volume' : ''}. Then: docker compose up -d
set -eu
BUNDLE="$(cd "$(dirname "$0")" && pwd)"
STACK="$(cd "\${1:-$BUNDLE/..}" && pwd)"
[ -f "$STACK/docker-compose.yml" ] || { echo "load.sh: $STACK has no docker-compose.yml — pass the stack folder" >&2; exit 1; }

cd "$BUNDLE"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c SHA256SUMS || { echo "load.sh: the bundle changed on the way — nothing was loaded" >&2; exit 1; }
else
  shasum -a 256 -c SHA256SUMS || { echo "load.sh: the bundle changed on the way — nothing was loaded" >&2; exit 1; }
fi

missing=0
for ref in $(sed -n 's/^[[:space:]]*image:[[:space:]]*"\\{0,1\\}\\([^"[:space:]]*\\)"\\{0,1\\}[[:space:]]*$/\\1/p' "$STACK/docker-compose.yml"); do
  grep -Fxq "$ref" ${FILES.list} || { echo "load.sh: the stack needs $ref, which this bundle does not carry" >&2; missing=1; }
done
[ "$missing" -eq 0 ] || { echo "load.sh: make the bundle again from this stack folder — nothing was loaded" >&2; exit 1; }

docker load -i ${FILES.images}
while read -r ref; do
  docker image inspect "$ref" >/dev/null 2>&1 || { echo "load.sh: $ref is missing after the load" >&2; exit 1; }
done < ${FILES.list}
${
  meta.model
    ? `
# The model (${meta.model.id}) into the engine's volume. Through compose, so the
# volume is the stack's own. tar reads a file: nothing is downloaded.
cd "$STACK"
docker compose run --rm --no-deps -T -v "$BUNDLE:/bundle:ro" --entrypoint tar ${meta.model.service} \\
  --no-same-owner -xf /bundle/${FILES.model} -C /root/.ollama
`
    : ''
}
echo "load.sh: $(wc -l < "$BUNDLE/${FILES.list}" | tr -d ' ') images loaded${meta.model ? `, model ${meta.model.id} in place` : ''}. Next: cd $STACK && docker compose up -d"
`;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const USAGE = `node deploy/bundle.mjs create --stack <stack folder> [--out <dir>] [--force] [--no-pull]

Packs what a stack generated with --offline needs from the internet: its
images (and the local model, if it runs one), checked, with checksums and a
load.sh for the offline host. Run it where Docker can reach the registry
(docker login first while the images are private). --out defaults to
<stack folder>/bundle. --no-pull takes the release's own images from this
machine (built here) instead of pulling them; others are pulled as usual.`;

async function main(argv) {
  const [command, ...rest] = argv;
  if (command !== 'create' || rest.includes('--help')) {
    console.log(USAGE);
    process.exit(command === undefined || rest.includes('--help') ? 0 : 1);
  }
  /** @type {Record<string, string | true>} */
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--no-pull') opts.noPull = true;
    else if (arg === '--stack' || arg === '--out') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) fail(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
    } else fail(`unknown argument ${arg}\n\n${USAGE}`);
  }
  if (typeof opts.stack !== 'string') fail(`--stack is required\n\n${USAGE}`);
  const out = typeof opts.out === 'string' ? opts.out : join(opts.stack, 'bundle');
  const result = await createBundle({ stack: opts.stack, out, force: opts.force === true, pull: opts.noPull !== true });
  console.log(`\nbundle written to ${result.dir}:`);
  for (const name of result.files) console.log(`  ${name}`);
  console.log(`\ncarry the folder to the offline host, then:  ./${FILES.loader} <stack folder> && docker compose up -d`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof BundleError ? `bundle: ${err.message}` : err);
    process.exit(1);
  });
}
