/**
 * Installing without internet (docs/NETWORK.md): `provision.mjs --offline`
 * writes a stack that never pulls, and `bundle.mjs` packs what it needs. CI
 * has no Docker daemon, so docker is replaced by a recorder: what is checked
 * here is what would run, in which order, and what the bundle claims. The
 * same flow ran against a real daemon (both image stores) and the real engine
 * when this was written; deploy/stack-test.mjs runs the images under Docker.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BundleError, createBundle, FILES, imagesOfStack, renderLicences, renderLoadScript, sha256Hex } from '../bundle.mjs';
import { THIRD_PARTY } from '../images.mjs';
import { ENGINE_IMAGE, LOCAL_MODELS } from '../local-models.mjs';
import { egressOf, parseArgs, planStack, renderCompose, renderReadme, writeStack } from '../provision.mjs';

const CADDY = THIRD_PARTY.get('caddy')!.ref;
const DIGEST = (n: number) => `sha256:${String(n).padStart(64, '0')}`;
const REGISTRY = 'registry.example.com/erp';
const BASE = ['--customer', 'firma', '--domain', 'erp.firma.internal', '--modules', 'mod-04-invoice-billing', '--network', 'internal', '--tls', 'internal'];
const secret = () => 's'.repeat(64);

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A digest list for every release image the stack could name, as CI writes it. */
function digestFile(dir: string): string {
  const plan = planStack(parseArgs([...BASE, '--out', '/tmp/x', '--image-version', '1.2.3', '--image-registry', REGISTRY]), { secret });
  const ids = [...plan.services.map((s: { service: { id: string } }) => s.service.id), ...plan.modules.map((m: { mod: { id: string } }) => m.mod.id), 'setup'];
  const file = join(dir, 'images-1.2.3.json');
  writeFileSync(file, JSON.stringify({ version: '1.2.3', images: ids.map((id, i) => ({ id, ref: `${REGISTRY}-${id}:1.2.3`, digest: `${REGISTRY}-${id}@${DIGEST(i + 1)}` })) }));
  return file;
}

function offlineStack(...extra: string[]): string {
  const dir = scratch();
  const out = join(dir, 'stack');
  const options = parseArgs([...BASE, '--out', out, '--image-version', '1.2.3', '--image-registry', REGISTRY, '--offline', ...extra]);
  writeStack(planStack(options, { secret }), out);
  return out;
}

/** Records every docker call; `save` and the model's tar write a file, as the real ones would. */
function recorder(opts: { listed?: string } = {}) {
  const calls: string[][] = [];
  const docker = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'save') writeFileSync(args[2], 'images');
    if (args.includes('tar') && args.includes('-cf')) {
      const outMount = args[args.indexOf('-v', args.indexOf('-v') + 1) + 1].split(':')[0];
      writeFileSync(join(outMount, FILES.model), 'weights');
    }
    if (args[0] === 'exec' && args.at(-1) === 'list') return opts.listed ?? '';
    return '';
  };
  return { calls, docker };
}

describe('an offline stack', () => {
  it('needs a release and a certificate without internet', () => {
    expect(() => parseArgs([...BASE, '--out', '/x', '--offline'])).toThrow(/--offline needs --image-version/);
    expect(() => parseArgs(['--customer', 'a', '--domain', 'a.firma.at', '--modules', 'mod-04-invoice-billing', '--out', '/x', '--image-version', '1.2.3', '--offline'])).toThrow(
      /--offline cannot use --tls acme/,
    );
  });

  it('never pulls, and names release images by tag even when pinned', () => {
    const dir = scratch();
    const plan = planStack(parseArgs([...BASE, '--out', '/x', '--image-version', '1.2.3', '--image-registry', REGISTRY, '--image-digests', digestFile(dir), '--offline']), { secret });
    const compose = renderCompose(plan);
    const images = compose.match(/^\s+image: .*$/gm)!;
    expect(compose.match(/pull_policy: "never"/g)!.length).toBe(images.length);
    // The classic image store forgets a registry digest on `docker load`: a pinned reference would not be found.
    expect(compose).not.toMatch(/@sha256:/);
    expect(plan.images!.digests).toBeTruthy();
  });

  it('runs backups from the loaded setup image without pulling it', () => {
    const backup = readFileSync(join(offlineStack(), 'backup.sh'), 'utf8');
    expect(backup).toMatch(/docker run --rm \$TTY --pull never /);
    expect(backup).toMatch(/^IMAGE='registry\.example\.com\/erp-setup:1\.2\.3'$/m);
  });

  it('says in the README how the bundle is made and loaded, and lists no registry as leaving the network', () => {
    const plan = planStack(parseArgs([...BASE, '--out', '/x', '--image-version', '1.2.3', '--offline']), { secret });
    const readme = renderReadme(plan);
    expect(readme).toMatch(/installed \*\*without internet\*\*/);
    expect(readme).toMatch(/node deploy\/bundle\.mjs create --stack/);
    expect(readme).toMatch(/\.\/bundle\/load\.sh \./);
    expect(readme).not.toMatch(/docker compose pull/);
    expect(egressOf(plan).map((r: { who: string }) => r.who)).not.toContain('Docker');
  });
});

describe('making a bundle', () => {
  it('collects every image the stack names, monitoring and the backup image included', () => {
    const refs = imagesOfStack(offlineStack());
    expect(refs).toEqual(expect.arrayContaining([CADDY, THIRD_PARTY.get('prom/prometheus')!.ref, `${REGISTRY}-mod-04-invoice-billing:1.2.3`, `${REGISTRY}-setup:1.2.3`]));
    expect(new Set(refs).size).toBe(refs.length);
  });

  it('refuses a stack that would still pull or build', async () => {
    const dir = scratch();
    const pulling = join(dir, 'pulling');
    writeStack(planStack(parseArgs([...BASE, '--out', pulling, '--image-version', '1.2.3']), { secret }), pulling);
    await expect(createBundle({ stack: pulling, out: join(dir, 'b1'), docker: recorder().docker })).rejects.toThrow(/Re-provision it with --offline/);
    const building = join(dir, 'building');
    writeStack(planStack(parseArgs([...BASE, '--out', building]), { secret }), building);
    await expect(createBundle({ stack: building, out: join(dir, 'b2'), docker: recorder().docker })).rejects.toThrow(/an offline host cannot/);
  });

  it('pulls a pinned image by its digest and tags it, then saves all in one file', async () => {
    const dir = scratch();
    const out = join(dir, 'stack');
    writeStack(planStack(parseArgs([...BASE, '--out', out, '--image-version', '1.2.3', '--image-registry', REGISTRY, '--image-digests', digestFile(dir), '--offline']), { secret }), out);
    const { calls, docker } = recorder();
    const result = await createBundle({ stack: out, out: join(dir, 'bundle'), docker, now: () => new Date('2027-01-01T00:00:00Z') });
    const mod = `${REGISTRY}-mod-04-invoice-billing`;
    const pull = calls.findIndex((c) => c[0] === 'pull' && c[1].startsWith(`${mod}@sha256:`));
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(calls[pull + 1]).toEqual(['tag', calls[pull][1], `${mod}:1.2.3`]);
    // Other publishers' images too: by the digest that was scanned, under the name the compose file has.
    const caddy = calls.findIndex((c) => c[0] === 'pull' && c[1] === `caddy@${THIRD_PARTY.get('caddy')!.digest}`);
    expect(calls[caddy + 1]).toEqual(['tag', calls[caddy][1], CADDY]);
    const saves = calls.filter((c) => c[0] === 'save');
    expect(saves).toHaveLength(1);
    expect(saves[0].slice(3).sort()).toEqual(imagesOfStack(out));
    expect(result.meta).toMatchObject({ format: 1, customer: 'firma', release: { version: '1.2.3', registry: REGISTRY, pinned: true }, model: null });
    expect(result.meta.images.find((i: { ref: string }) => i.ref === `${mod}:1.2.3`)!.digest).toMatch(/^sha256:/);
  });

  it('names whose software it hands over, and refuses an image it cannot name', () => {
    const refs = [`${REGISTRY}-ps-01-identity:1.2.3`, CADDY, ENGINE_IMAGE];
    const text = renderLicences(refs, `${REGISTRY}-`, LOCAL_MODELS[0]);
    for (const part of [`${REGISTRY}-ps-01-identity:1.2.3`, 'Caddy, Apache-2.0', 'Ollama, MIT', LOCAL_MODELS[0].engineModel, '/THIRD-PARTY-NOTICES.txt', 'three years']) expect(text).toContain(part);
    expect(() => renderLicences(['unknown/thing:1'], `${REGISTRY}-`, null)).toThrow(/name its licence/);
  });

  it('writes checksums sha256sum can check, and a loader that is executable', async () => {
    const out = offlineStack();
    const bundle = join(out, 'bundle');
    await createBundle({ stack: out, out: bundle, docker: recorder().docker });
    const sums = readFileSync(join(bundle, FILES.sums), 'utf8').trim().split('\n');
    expect(sums.map((l) => l.split('  ')[1])).toEqual([FILES.images, FILES.list, FILES.meta, FILES.loader, FILES.licences]);
    for (const line of sums) {
      const [hex, name] = line.split('  ');
      expect(await sha256Hex(join(bundle, name))).toBe(hex);
    }
    expect(statSync(join(bundle, FILES.loader)).mode & 0o111).toBeTruthy();
  });

  it('takes the release images built here with --no-pull, and still pulls the others', async () => {
    const out = offlineStack();
    const { calls, docker } = recorder();
    await createBundle({ stack: out, out: join(out, 'bundle'), pull: false, docker });
    const pulled = calls.filter((c) => c[0] === 'pull').map((c) => c[1]);
    expect(pulled).toContain(`caddy@${THIRD_PARTY.get('caddy')!.digest}`);
    expect(pulled.filter((r) => r.startsWith(REGISTRY))).toEqual([]);
    expect(calls).toContainEqual(['image', 'inspect', '--format', '{{json .RepoDigests}}', `${REGISTRY}-mod-04-invoice-billing:1.2.3`]);
  });

  it('refuses to overwrite a bundle unless told to', async () => {
    const out = offlineStack();
    const bundle = join(out, 'bundle');
    await createBundle({ stack: out, out: bundle, docker: recorder().docker });
    await expect(createBundle({ stack: out, out: bundle, docker: recorder().docker })).rejects.toThrow(/--force/);
    await expect(createBundle({ stack: out, out: bundle, force: true, docker: recorder().docker })).resolves.toBeTruthy();
  });

  it('downloads the model with the engine itself, checks it against the catalogue, and leaves nothing behind', async () => {
    const model = LOCAL_MODELS.find((m) => m.id === 'qwen3.5-4b')!;
    const out = offlineStack('--modules', 'mod-18-ai-agents', '--local-model', model.id);
    const listed = `NAME          ID              SIZE      MODIFIED\n${model.engineModel}    ${model.digest.slice(7, 19)}    3.3 GB    1 second ago\n`;
    const { calls, docker } = recorder({ listed });
    const result = await createBundle({ stack: out, out: join(out, 'bundle'), docker });
    expect(calls).toContainEqual(expect.arrayContaining(['exec', 'ollama', 'pull', model.engineModel]));
    expect(calls.find((c) => c[0] === 'run' && c[1] === '-d')).toContain(ENGINE_IMAGE);
    expect(calls.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm')).toBe(true);
    expect(result.meta.model).toMatchObject({ id: model.id, digest: model.digest, service: 'ps14-engine' });
    expect(readFileSync(join(out, 'bundle', FILES.sums), 'utf8')).toMatch(/ {2}model\.tar$/m);
    expect(readFileSync(join(out, 'bundle', FILES.loader), 'utf8')).toMatch(/--entrypoint tar ps14-engine/);
  });

  it('refuses a model the engine downloaded as another version, and still cleans up', async () => {
    const model = LOCAL_MODELS.find((m) => m.id === 'qwen3.5-4b')!;
    const out = offlineStack('--modules', 'mod-18-ai-agents', '--local-model', model.id);
    const { calls, docker } = recorder({ listed: `${model.engineModel}    0123456789ab    3.3 GB    now\n` });
    await expect(createBundle({ stack: out, out: join(out, 'bundle'), docker })).rejects.toThrow(BundleError);
    expect(calls.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm')).toBe(true);
    expect(existsSync(join(out, 'bundle', FILES.model))).toBe(false);
  });
});

describe('the loader', () => {
  /** A bundle with a fake `docker` first on PATH, logging what it is asked. */
  async function prepared() {
    const out = offlineStack();
    const bundle = join(out, 'bundle');
    await createBundle({ stack: out, out: bundle, docker: recorder().docker });
    const bin = scratch();
    const log = join(bin, 'docker.log');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
    const run = () => spawnSync('sh', [join(bundle, FILES.loader), out], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return { out, bundle, log, run };
  }

  it('checks, then loads, then confirms every image', async () => {
    const { log, run } = await prepared();
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls[0]).toBe(`load -i ${FILES.images}`);
    expect(calls.filter((c) => c.startsWith('image inspect')).length).toBe(calls.length - 1);
  });

  it('loads nothing when a file changed on the way', async () => {
    const { bundle, log, run } = await prepared();
    writeFileSync(join(bundle, FILES.images), 'other bytes');
    const res = run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/changed on the way/);
    expect(existsSync(log)).toBe(false);
  });

  it('loads nothing when the stack needs an image the bundle lacks', async () => {
    const { out, log, run } = await prepared();
    const compose = join(out, 'docker-compose.yml');
    writeFileSync(compose, readFileSync(compose, 'utf8').replace(CADDY, 'caddy:3-alpine'));
    const res = run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/needs caddy:3-alpine, which this bundle does not carry/);
    expect(existsSync(log)).toBe(false);
  });

  it('is plain sh', () => {
    const script = renderLoadScript({ created: 'now', customer: 'a', release: { version: '1.2.3' }, model: null });
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(spawnSync('sh', ['-n'], { input: script }).status).toBe(0);
  });
});

describe('the setup assistant and an offline install', () => {
  const FORM = { customer: 'firma', domain: 'erp.firma.internal', modules: ['mod-04-invoice-billing'], network: 'internal', tls: 'internal' };

  it('asks for a release and a certificate without internet, and says so at the option', async () => {
    const { previewOf } = await import('../setup.mjs');
    expect(previewOf({ ...FORM, offline: true }).errors.map((e: { field: string }) => e.field)).toEqual(['offline']);
    expect(previewOf({ ...FORM, domain: 'erp.firma.at', network: 'public', tls: '', imageVersion: '1.2.3', offline: true }).errors.map((e: { field: string }) => e.field)).toEqual(['offline']);
    expect(previewOf({ ...FORM, imageVersion: '1.2.3', offline: true }).ok).toBe(true);
  });

  it('reads the choice back from a stack, and starts it without pulling', async () => {
    const { commandsFor, generate, loadStack } = await import('../setup.mjs');
    const out = join(scratch(), 'stack');
    generate({ ...FORM, imageVersion: '1.2.3', offline: true, out });
    expect(loadStack(out).form).toMatchObject({ offline: true });
    expect(commandsFor('compose-up', out).map((s: { label: string }) => s.label)).toEqual(['docker compose up -d']);
    expect(commandsFor('bundle', out)[0].args).toEqual(expect.arrayContaining(['create', '--stack', out]));
  });
});
