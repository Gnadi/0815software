import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDotEnv } from '../provision.mjs';

/**
 * Running the generator over a stack that is in use (docs/PROVISIONING.md § 5)
 * — every release update does. Run as an operator runs it: whatever they set
 * or do not repeat survives, and nothing is lost without a word.
 */

const PROVISION = fileURLToPath(new URL('../provision.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'reprovision-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const provision = (dir: string, modules: string, ...more: string[]) =>
  execFileSync(process.execPath, [PROVISION, '--customer', 'acme', '--domain', 'acme.example.com', '--modules', modules, '--out', dir, ...more], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const envOf = (dir: string) => parseDotEnv(readFileSync(join(dir, '.env'), 'utf8')) as Record<string, string>;
const again = ['--force', '--keep-secrets'];

describe('re-provisioning a stack in use', () => {
  it('keeps the keys of a service left out, and has them again when it comes back', () => {
    const dir = join(root, 'keys');
    provision(dir, 'mod-04-invoice-billing,mod-18-ai-agents', '--all-services');
    const before = envOf(dir);
    const bankKey = before.PS12_EBICS_KEY_SECRET!;
    expect(bankKey).toMatch(/^[0-9a-f]{64}$/);

    const said = provision(dir, 'mod-03-inventory-management', '--reset-options', ...again);
    expect(said).toMatch(/No longer in the stack: .*ps-12-banking.* — volumes and keys stay/);
    expect(said).toMatch(/nothing in this selection uses them: .*PS12_EBICS_KEY_SECRET/);
    const without = envOf(dir);
    expect(without.PS12_EBICS_KEY_SECRET).toBe(bankKey);
    // Nothing of the old file went missing, whichever package it belonged to —
    // except settings nobody had filled in, which hold nothing.
    expect(Object.keys(before).filter((name) => before[name] !== 'FILL-ME-IN' && without[name] !== before[name])).toEqual([]);

    provision(dir, 'mod-04-invoice-billing,mod-18-ai-agents', '--all-services', ...again);
    expect(envOf(dir)).toMatchObject(before);
    expect(readFileSync(join(dir, '.env'), 'utf8')).not.toMatch(/Not used by this selection[\s\S]*PS12_EBICS_KEY_SECRET/);
  });

  it('keeps lines the operator added, character for character', () => {
    const dir = join(root, 'lines');
    provision(dir, 'mod-03-inventory-management');
    appendFileSync(join(dir, '.env'), `\n# mine\nRATE_LIMIT_RPM=1200\nSTRIPE_KEY="sk_$x #1"\n`);
    provision(dir, 'mod-03-inventory-management', ...again);
    provision(dir, 'mod-03-inventory-management', ...again);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text.match(/^RATE_LIMIT_RPM=1200$/gm)).toHaveLength(1);
    expect(text.match(/^STRIPE_KEY="sk_\$x #1"$/gm)).toHaveLength(1);
  });

  it('leaves the .env it replaces beside the new one, private — also when every secret is new', () => {
    const dir = join(root, 'old');
    provision(dir, 'mod-03-inventory-management');
    const first = readFileSync(join(dir, '.env'), 'utf8');
    const olds = () => readdirSync(dir).filter((n) => /^\.env\.\d{8}T\d{6}Z/.test(n));
    expect(olds()).toEqual([]);
    // Nothing changed: no copy piles up.
    provision(dir, 'mod-03-inventory-management', ...again);
    expect(olds()).toEqual([]);
    const said = provision(dir, 'mod-03-inventory-management', '--force');
    expect(olds()).toHaveLength(1);
    expect(said).toContain(olds()[0]!);
    const kept = parseDotEnv(readFileSync(join(dir, olds()[0]!), 'utf8'));
    expect(kept).toEqual(parseDotEnv(first));
    expect(envOf(dir).MOD03_SESSION_SECRET).not.toBe(kept.MOD03_SESSION_SECRET);
    if (process.platform !== 'win32') for (const name of ['.env', olds()[0]!]) expect([name, statSync(join(dir, name)).mode & 0o777]).toEqual([name, 0o600]);
    expect(readdirSync(dir)).not.toContain('.env.new');
  });

  it('takes options left out from the manifest, and says so; one given on the command line wins', () => {
    const dir = join(root, 'options');
    const manifest = () => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    provision(dir, 'mod-18-ai-agents', '--org', 'acme-group', '--network', 'internal', '--tls', 'internal', '--bind', '10.0.0.5', '--mail', 'smtp', '--language', 'de', '--browsers', '4', '--image-version', '1.2.0');
    const before = manifest();
    const said = provision(dir, 'mod-18-ai-agents', ...again);
    expect(said).toMatch(/As before \(manifest\.json\): .*--org acme-group.*--network internal.*--tls internal.*--bind 10\.0\.0\.5.*--mail smtp.*--language de.*--browsers 4.*--image-version 1\.2\.0/);
    expect({ ...manifest(), generatedAt: 0 }).toEqual({ ...before, generatedAt: 0 });

    provision(dir, 'mod-18-ai-agents', '--image-version', '1.3.0', '--mail', 'none', ...again);
    expect(manifest()).toMatchObject({ mail: 'none', identityOrg: 'acme-group', images: { version: '1.3.0' }, tls: 'internal' });

    provision(dir, 'mod-18-ai-agents', '--reset-options', ...again);
    expect(manifest()).toMatchObject({ mail: 'none', language: 'en', identityOrg: 'acme', network: 'public', tls: 'acme', bind: null, images: null });
  });

  it('leaves the alert receiver the operator set, and renews one nobody touched', () => {
    const dir = join(root, 'alerts');
    const file = join(dir, 'monitoring/alertmanager.yml');
    provision(dir, 'mod-03-inventory-management');
    const generated = readFileSync(file, 'utf8');
    writeFileSync(file, `${generated}# old\n`);
    provision(dir, 'mod-03-inventory-management', ...again);
    expect(readFileSync(file, 'utf8')).not.toContain('# old');
    const mine = generated.replace('http://FILL-ME-IN', 'https://hooks.acme.example.com/alerts');
    expect(mine).not.toBe(generated);
    writeFileSync(file, mine);
    expect(provision(dir, 'mod-03-inventory-management', ...again)).toMatch(/Kept\s+monitoring\/alertmanager\.yml/);
    expect(readFileSync(file, 'utf8')).toBe(mine);
  });

  it('refuses another customer’s folder', () => {
    const dir = join(root, 'other');
    provision(dir, 'mod-03-inventory-management');
    expect(() => execFileSync(process.execPath, [PROVISION, '--customer', 'blau', '--domain', 'blau.example.com', '--modules', 'mod-03-inventory-management', '--out', dir, '--force'], { stdio: 'pipe' })).toThrow(/is the stack of "acme"/);
  });
});
