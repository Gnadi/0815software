/**
 * Release images (deploy/images.mjs, .github/workflows/images.yml) and a
 * stack that pulls them instead of building. The naming is the contract
 * between the workflow that pushes and the compose file that pulls: if the
 * two disagree, `docker compose pull` fails on the customer's host.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { modules, services } from '../../modules/registry.mjs';
import { buildMatrix, DEFAULT_IMAGE_REGISTRY, imageRef } from '../images.mjs';
import { parseArgs, planStack, renderCompose, renderManifest, renderReadme } from '../provision.mjs';
import { commandsFor, generate, loadStack } from '../setup.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const BASE = ['--customer', 'b', '--modules', 'mod-04-invoice-billing,mod-13-offers', '--domain', 'b.example.com', '--out', 'x'];

describe('image names', () => {
  it('are registry, package id and version', () => {
    expect(imageRef('mod-04-invoice-billing', { version: '1.2.0' })).toBe(`${DEFAULT_IMAGE_REGISTRY}-mod-04-invoice-billing:1.2.0`);
    expect(imageRef('ps-01-identity', { version: '1.2.0-rc.1', registry: 'registry.example.com/acme/erp' })).toBe('registry.example.com/acme/erp-ps-01-identity:1.2.0-rc.1');
  });

  it('refuse what a registry or a release would not accept', () => {
    expect(() => imageRef('ps-01-identity', { version: 'latest' })).toThrow(/version/);
    expect(() => imageRef('ps-01-identity', { version: '1.0.0', registry: 'GHCR.io/Gnadi/x' })).toThrow(/lowercase/);
  });
});

describe('the build matrix', () => {
  it('builds exactly one image per service and module in the registry, with a Dockerfile that exists', () => {
    const matrix = buildMatrix();
    expect(matrix.map((m: { id: string }) => m.id).sort()).toEqual([...services.map((s) => s.id), ...modules.map((m) => m.id), 'setup'].sort());
    for (const entry of matrix) expect(existsSync(join(ROOT, entry.dockerfile))).toBe(true);
  });

  it('is what the workflow builds from', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/images.yml'), 'utf8');
    expect(workflow).toContain('node deploy/images.mjs matrix');
    expect(workflow).toContain('node deploy/images.mjs ref');
  });
});

describe('a stack on release images', () => {
  it('pulls every service and module image and builds nothing', () => {
    const plan = planStack(parseArgs([...BASE, '--image-version', 'v1.2.0']));
    const compose = renderCompose(plan, '../..');
    expect(compose).not.toContain('build:');
    expect(compose).not.toContain('dockerfile');
    for (const { service } of plan.services) expect(compose).toContain(imageRef(service.id, { version: '1.2.0' }));
    for (const { mod } of plan.modules) expect(compose).toContain(imageRef(mod.id, { version: '1.2.0' }));
    expect(JSON.parse(renderManifest(plan)).images).toEqual({ version: '1.2.0', registry: DEFAULT_IMAGE_REGISTRY });
  });

  it('tells the operator to sign in and pull, and that going back means restoring', () => {
    const readme = renderReadme(planStack(parseArgs([...BASE, '--image-version', '1.2.0'])));
    expect(readme).toContain('docker login ghcr.io');
    expect(readme).toContain('docker compose pull');
    expect(readme).toMatch(/restoring the backup taken before the upgrade/);
    expect(readme).not.toContain('git pull');
  });

  it('still builds from the checkout without a version', () => {
    const plan = planStack(parseArgs(BASE));
    expect(plan.images).toBeNull();
    expect(renderCompose(plan, '../..')).toContain('dockerfile: "deploy/module.Dockerfile"');
  });

  it('refuses a version or registry that could not be pulled', () => {
    expect(() => parseArgs([...BASE, '--image-version', 'latest'])).toThrow(/release version/);
    expect(() => parseArgs([...BASE, '--image-registry', 'ghcr.io/a/b'])).toThrow(/needs --image-version/);
    expect(() => parseArgs([...BASE, '--image-version', '1.0.0', '--image-registry', 'Ghcr.io/A'])).toThrow(/lowercase/);
  });

  it('is pulled, not built, by the setup assistant, and read back with its version', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'images-test-')), 'stack');
    dirs.push(out);
    generate({ customer: 'b', domain: 'b.example.com', modules: ['mod-04-invoice-billing'], imageVersion: '1.2.0', out });
    expect(commandsFor('compose-up', out).map((c: { label: string }) => c.label)).toEqual(['docker compose pull', 'docker compose up -d']);
    expect(loadStack(out).form).toMatchObject({ imageVersion: '1.2.0', imageRegistry: DEFAULT_IMAGE_REGISTRY });
  });
});

describe('.dockerignore', () => {
  it('keeps secrets and customer stacks out of every build context', () => {
    const ignore = readFileSync(join(ROOT, '.dockerignore'), 'utf8').split('\n');
    for (const pattern of ['**/.env', '**/.env.*', '**/backup.env', 'customers']) expect(ignore).toContain(pattern);
  });
});
