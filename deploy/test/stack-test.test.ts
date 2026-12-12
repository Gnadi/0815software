/**
 * deploy/stack-test.mjs runs only where Docker is (the release workflow); what
 * it decides without Docker is pinned here, along with the workflow's promise
 * that no image is pushed before the stack test has passed.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { planStack, parseArgs as provisionArgs, renderManifest } from '../provision.mjs';
import { DATA_MODULE, imagesOf, parseArgs, parsePs, previousRelease, renderOverride, withBackupTarget } from '../stack-test.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function manifestFor(extra: string[] = []) {
  const options = provisionArgs([
    '--customer', 'stacktest', '--domain', 'stacktest.example.test',
    '--modules', [DATA_MODULE, ...extra].join(','), '--image-version', '1.2.0', '--out', '/tmp/unused',
  ]);
  return JSON.parse(renderManifest(planStack(options)));
}

describe('arguments', () => {
  it('needs a release version and always includes the module whose data it checks', () => {
    expect(() => parseArgs([])).toThrow(/--image-version is required/);
    const opts = parseArgs(['--image-version', 'v1.2.0', '--modules', 'mod-13-offers']);
    expect(opts).toMatchObject({ version: '1.2.0', modules: [DATA_MODULE, 'mod-13-offers'], port: 18003 });
    expect(() => parseArgs(['--image-version', '1.2'])).toThrow(/not a version/);
    expect(() => parseArgs(['--image-version', '1.2.0', '--from-version', '1.2.0'])).toThrow(/must differ/);
  });
});

describe('the stack it runs', () => {
  it('runs every image of the stack at the tested version', () => {
    const refs = imagesOf(manifestFor()).map((i: { ref: string }) => i.ref);
    expect(refs).toContain(`ghcr.io/gnadi/0815software-${DATA_MODULE}:1.2.0`);
    expect(refs).toContain('ghcr.io/gnadi/0815software-ps-01-identity:1.2.0');
  });

  it('keeps Caddy off, publishes only the data module, on loopback', () => {
    const manifest = manifestFor(['mod-13-offers']);
    const override = renderOverride(manifest, { port: 18003 });
    expect(override).toContain('  caddy:\n    profiles: ["off"]\n');
    expect(override.match(/ports:/g)).toHaveLength(1);
    expect(override).toContain('  inventory:\n    healthcheck:\n      interval: 3s\n      start_period: 60s\n    ports:\n      - "127.0.0.1:18003:3003"\n');
    for (const name of [...manifest.services.map((s: { composeName: string }) => s.composeName), 'offers']) {
      expect(override).toContain(`  ${name}:\n    healthcheck:\n      interval: 3s\n`);
    }
  });

  it('points backup.env at its own folder without touching the passphrase', () => {
    const env = 'BACKUP_TARGETS=\nBACKUP_PASSPHRASE=abc\nBACKUP_ALLOW_SAME_DISK=\n';
    expect(withBackupTarget(env, '/tmp/x')).toBe('BACKUP_TARGETS=/tmp/x\nBACKUP_PASSPHRASE=abc\nBACKUP_ALLOW_SAME_DISK=yes\n');
  });
});

describe('helpers', () => {
  it('updates from the highest earlier release, never from a pre-release', () => {
    const tags = ['v1.0.0', 'v1.1.0', 'v1.10.0', 'v1.2.0-rc.1', 'v2.0.0', 'nightly', ''];
    expect(previousRelease(tags, '1.11.0')).toBe('1.10.0');
    expect(previousRelease(tags, '1.2.0')).toBe('1.1.0');
    expect(previousRelease(tags, '1.0.0')).toBeNull();
    expect(previousRelease([], '1.0.0')).toBeNull();
  });

  it('reads `compose ps` JSON in the old array and the new line form', () => {
    expect(parsePs('[{"Image":"a"},{"Image":"b"}]')).toEqual([{ Image: 'a' }, { Image: 'b' }]);
    expect(parsePs('{"Image":"a"}\n{"Image":"b"}\n')).toEqual([{ Image: 'a' }, { Image: 'b' }]);
    expect(parsePs('')).toEqual([]);
  });
});

describe('the release workflow', () => {
  const workflow = readFileSync(`${ROOT}.github/workflows/images.yml`, 'utf8');

  it('pushes nothing before the stack test passes', () => {
    expect(workflow).toMatch(/\n {2}build:\n {4}needs: \[plan, stack-test\]\n/);
    const job = workflow.slice(workflow.indexOf('\n  stack-test:'), workflow.indexOf('\n  build:'));
    expect(job).toContain('packages: read');
    expect(job).not.toContain('packages: write');
    expect(job).not.toContain('docker push');
    expect(job).toContain('node deploy/stack-test.mjs --image-version "$VERSION" --build');
    expect(job).toContain('--from-version "$PREVIOUS"');
  });
});

describe('the offline run', () => {
  it('is a fresh install only, and is said apart from the update test', () => {
    expect(parseArgs(['--image-version', '1.2.0', '--offline'])).toMatchObject({ offline: true });
    expect(() => parseArgs(['--image-version', '1.2.0', '--from-version', '1.1.0', '--offline'])).toThrow(/fresh install/);
  });
});
