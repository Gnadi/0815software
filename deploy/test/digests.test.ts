/**
 * A stack pinned to the digests of its release (images-<v>.json, written by
 * the release workflow) runs exactly the bytes CI tested: a tag can be pushed
 * again, a digest cannot change. These pin how the list is read, that a stack
 * is pinned all or nothing, and that a re-provision keeps the pins.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { imageRef, releaseDigests } from '../images.mjs';
import { carryDigests, parseArgs, planStack, renderBackupScript, renderCompose, renderManifest, renderReadme } from '../provision.mjs';
import { fieldErrors, previewOf } from '../setup.mjs';

const REG = 'ghcr.io/gnadi/0815software';
const IDS = ['ps-01-identity', 'ps-03-notification-hub', 'ps-07-audit-log', 'mod-03-inventory-management', 'mod-13-offers', 'setup'];
const digestOf = (id: string) => `sha256:${Buffer.from(id).toString('hex').padEnd(64, '0').slice(0, 64)}`;
const release = (version = '1.2.0', ids = IDS) =>
  JSON.stringify({
    version,
    images: ids.map((id) => ({ id, ref: `${REG}-${id}:${version}`, digest: `${REG}-${id}@${digestOf(id)}` })),
  });

let dir = '';
let file = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'digests-'));
  file = join(dir, 'images-1.2.0.json');
  writeFileSync(file, release());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ARGS = ['--customer', 'b', '--domain', 'b.example.com', '--modules', 'mod-03-inventory-management', '--out', '/tmp/unused', '--image-version', '1.2.0'];

describe('the digest list', () => {
  it('reads what the release workflow writes', () => {
    const digests = releaseDigests(release(), { version: '1.2.0' });
    expect(digests['ps-01-identity']).toBe(digestOf('ps-01-identity'));
    expect(imageRef('ps-01-identity', { version: '1.2.0', digests })).toBe(`${REG}-ps-01-identity:1.2.0@${digestOf('ps-01-identity')}`);
  });

  it('refuses a list of another release, registry or repository, and anything not a digest', () => {
    expect(() => releaseDigests(release('1.1.0'), { version: '1.2.0' })).toThrow(/is for 1.1.0, not 1.2.0/);
    expect(() => releaseDigests(release(), { version: '1.2.0', registry: 'registry.example.com/x' })).toThrow(/is not registry.example.com/);
    const other = JSON.parse(release());
    other.images[0].digest = `${REG}-ps-07-audit-log@${digestOf('x')}`;
    expect(() => releaseDigests(JSON.stringify(other), { version: '1.2.0' })).toThrow(/belongs to another repository/);
    other.images[0].digest = 'latest';
    expect(() => releaseDigests(JSON.stringify(other), { version: '1.2.0' })).toThrow(/not a sha256 digest/);
    expect(() => releaseDigests('nope', { version: '1.2.0' })).toThrow(/not JSON/);
  });
});

describe('a pinned stack', () => {
  it('pulls every image by digest and records the pins', () => {
    const plan = planStack(parseArgs([...ARGS, '--image-digests', file]));
    const compose = renderCompose(plan, '.');
    const images = [...compose.matchAll(/image: "?(ghcr\.io[^"\n]+)/g)].map((m) => m[1]);
    expect(images).toHaveLength(4);
    for (const ref of images) expect(ref).toMatch(/:1\.2\.0@sha256:[0-9a-f]{64}$/);
    // …and the setup image, which runs the backups (backup.sh).
    expect(JSON.parse(renderManifest(plan)).images.digests).toEqual(Object.fromEntries([...IDS.slice(0, 4), 'setup'].map((id) => [id, digestOf(id)])));
    expect(renderBackupScript(plan)).toContain(`IMAGE='${REG}-setup:1.2.0@${digestOf('setup')}'`);
    expect(renderReadme(plan)).toContain('pinned to its digest');
  });

  it('is pinned all or nothing', () => {
    writeFileSync(file, release('1.2.0', ['ps-01-identity', 'mod-03-inventory-management']));
    expect(() => planStack(parseArgs([...ARGS, '--image-digests', file]))).toThrow(/has no image for ps-03-notification-hub, ps-07-audit-log/);
    expect(() => parseArgs([...ARGS.slice(0, -2), '--image-digests', file])).toThrow(/needs --image-version/);
  });

  it('keeps its pins on a re-provision of the same release, and says when they cannot cover it', () => {
    const before = renderManifest(planStack(parseArgs([...ARGS, '--image-digests', file])));
    const same = carryDigests(planStack(parseArgs(ARGS)), before);
    expect(same.carried).toBe(true);
    expect(renderCompose(same.plan, '.')).toContain(`@${digestOf('mod-03-inventory-management')}`);
    // An upgrade runs on its own release's list, or on tags — never on the old pins.
    const upgrade = parseArgs(ARGS.map((a) => (a === '1.2.0' ? '1.3.0' : a)));
    expect(carryDigests(planStack(upgrade), before).carried).toBe(false);
    const grown = parseArgs(ARGS.map((a) => (a === 'mod-03-inventory-management' ? 'mod-03-inventory-management,mod-13-offers' : a)));
    expect(() => carryDigests(planStack(grown), before)).toThrow(/pass --image-digests images-1.2.0.json again/);
  });
});

describe('in the setup assistant', () => {
  const form = { customer: 'b', domain: 'b.example.com', modules: ['mod-03-inventory-management'], imageVersion: '1.2.0', out: '/tmp/unused-b' };

  it('marks a list of another release on its own field', () => {
    expect(fieldErrors({ ...form, imageVersion: '1.3.0', imageDigests: file })).toEqual([
      expect.objectContaining({ field: 'imageDigests', message: expect.stringMatching(/is for 1.2.0, not 1.3.0/) }),
    ]);
    expect(previewOf({ ...form, imageDigests: file }).plan!.images!.digests).toBeTruthy();
  });

  it('in its container, reads the list only from the mounted folder', () => {
    const saved = { ...process.env };
    Object.assign(process.env, { SETUP_IN_CONTAINER: '1', SETUP_STACKS_DIR: dir, SETUP_IMAGE_VERSION: '1.2.0' });
    try {
      expect(fieldErrors({ ...form, out: join(dir, 'b'), imageDigests: file })).toEqual([]);
      expect(fieldErrors({ ...form, out: join(dir, 'b'), imageDigests: '/etc/images-1.2.0.json' })).toContainEqual(
        expect.objectContaining({ field: 'imageDigests', message: expect.stringMatching(/mounted folder/) }),
      );
    } finally {
      for (const key of ['SETUP_IN_CONTAINER', 'SETUP_STACKS_DIR', 'SETUP_IMAGE_VERSION']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
