/**
 * The company-network profile of deploy/provision.mjs (docs/NETWORK.md):
 * where a stack is reached from, where its certificate comes from, and that
 * neither can be left to a default that only fails once a browser opens it.
 * The certificates under fixtures/certs are self-signed, for these tests only:
 * `wildcard` covers erp.example.internal and *.erp.example.internal, `bare`
 * only the first, `localhost` serves the HTTPS health check. Their validity is pinned by passing `now`.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CADDY_CA_DIR,
  CERT_FILE,
  certificateProblems,
  checkStackCertificate,
  hostNamesOf,
  isPrivateName,
  KEY_FILE,
  parseArgs,
  planStack,
  renderCaddyfile,
  renderCompose,
  renderEnv,
  renderManifest,
  renderReadme,
  writeStack,
} from '../provision.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/certs/', import.meta.url));
const pem = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const DOMAIN = 'erp.example.internal';
/** Inside both fixtures' validity (2026-12-12 … 2036-12-09). */
const NOW = Date.parse('2028-06-01T00:00:00Z');

const BASE = ['--customer', 'firma', '--domain', DOMAIN, '--modules', 'mod-04-invoice-billing,mod-13-offers', '--out', '/tmp/unused'];
const args = (...extra: string[]) => parseArgs([...BASE, ...extra]);
const plan = (...extra: string[]) => planStack(args(...extra), { secret: () => 's'.repeat(64), now: () => new Date(NOW) });

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'network-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('choosing the network and the certificate', () => {
  it('keeps the internet and Let’s Encrypt as the default, unchanged', () => {
    const options = parseArgs(['--customer', 'b', '--domain', 'b.example.com', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/x']);
    expect(options).toMatchObject({ network: 'public', tls: 'acme', bind: undefined });
  });

  it('refuses the company network without a certificate source, naming both', () => {
    expect(() => args('--network', 'internal')).toThrow(/needs --tls files .* or --tls internal/);
  });

  it('refuses Let’s Encrypt in the company network: it cannot reach the host', () => {
    expect(() => args('--network', 'internal', '--tls', 'acme')).toThrow(/cannot work with --network internal/);
  });

  it('refuses Let’s Encrypt for a name that exists only inside a network', () => {
    expect(() => parseArgs(['--customer', 'b', '--domain', 'erp.firma.local', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/x'])).toThrow(/no public authority signs/);
    expect(isPrivateName('erp.example.internal')).toBe(true);
    expect(isPrivateName('intern.firma.de')).toBe(false);
  });

  it('says that a DNS challenge is not offered yet instead of an unknown value', () => {
    expect(() => args('--network', 'internal', '--tls', 'dns:hetzner')).toThrow(/DNS challenge are not offered yet/);
  });

  it('refuses unknown networks, certificate sources and a bind that is no IPv4 address', () => {
    expect(() => args('--network', 'lan')).toThrow(/--network "lan" must be one of/);
    expect(() => args('--network', 'internal', '--tls', 'none')).toThrow(/--tls "none" must be one of/);
    expect(() => args('--network', 'internal', '--tls', 'internal', '--bind', '10.0.0.256')).toThrow(/not an IPv4 address/);
  });

  it('allows the company’s own certificate on the internet too', () => {
    expect(parseArgs(['--customer', 'b', '--domain', 'b.example.com', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/x', '--tls', 'files'])).toMatchObject({ network: 'public', tls: 'files' });
  });
});

describe('what the stack is generated with', () => {
  it('asks for no ACME address where no ACME authority is asked', () => {
    const p = plan('--network', 'internal', '--tls', 'internal');
    expect(p.settings).not.toHaveProperty('ACME_EMAIL');
    expect(p.placeholders).not.toContain('ACME_EMAIL');
    expect(renderEnv(p)).not.toContain('ACME_EMAIL');
    expect(renderCompose(p, '.')).not.toContain('ACME_EMAIL');
  });

  it('has Caddy sign with its own authority, kept in the stack folder rather than a volume', () => {
    const p = plan('--network', 'internal', '--tls', 'internal');
    const caddy = renderCaddyfile(p);
    expect(caddy).toContain('skip_install_trust');
    expect(caddy).not.toContain('email {$ACME_EMAIL}');
    // Every site block, the modules' and the platform's, takes the internal issuer.
    expect(caddy.match(/^\ttls internal$/gm)).toHaveLength(p.modules.length + 1);
    expect(renderCompose(p, '.')).toContain(`./${CADDY_CA_DIR}:/data/caddy/pki/authorities/local`);
  });

  it('has Caddy serve the company’s certificate, mounted read-only', () => {
    const p = plan('--network', 'internal', '--tls', 'files');
    const caddy = renderCaddyfile(p);
    expect(caddy.match(/^\ttls \/certs\/site\.crt \/certs\/site\.key$/gm)).toHaveLength(p.modules.length + 1);
    expect(renderCompose(p, '.')).toContain('./certs:/certs:ro');
  });

  it('publishes 80 and 443 on the one address given, and on every address otherwise', () => {
    expect(renderCompose(plan('--network', 'internal', '--tls', 'internal', '--bind', '10.0.0.5'), '.')).toContain('"10.0.0.5:443:443"');
    expect(renderCompose(plan('--network', 'internal', '--tls', 'internal'), '.')).toContain('"443:443"');
  });

  it('records the choice in the manifest, so a re-provision keeps it', () => {
    const manifest = JSON.parse(renderManifest(plan('--network', 'internal', '--tls', 'files', '--bind', '10.0.0.5')));
    expect(manifest).toMatchObject({ network: 'internal', tls: 'files', bind: '10.0.0.5' });
  });

  it('tells the IT which names to put into its own DNS and how devices come to trust the stack', () => {
    const readme = renderReadme(plan('--network', 'internal', '--tls', 'internal', '--bind', '10.0.0.5'));
    expect(readme).toContain('## In the company network');
    expect(readme).toContain(`invoicing.${DOMAIN}.  A  10.0.0.5`);
    expect(readme).toContain('Trusted Root');
    expect(readme).toContain('goes into every backup');
    expect(readme).not.toContain('Let’s Encrypt checks');
  });

  it('warns about .local, which phones resolve by multicast instead of asking the DNS server', () => {
    const local = planStack(parseArgs(['--customer', 'b', '--domain', 'erp.firma.local', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/x', '--network', 'internal', '--tls', 'internal']));
    expect(renderReadme(local)).toContain('multicast DNS');
    expect(renderReadme(plan('--network', 'internal', '--tls', 'internal'))).not.toContain('multicast DNS');
  });
});

describe('the company’s certificate', () => {
  const names = hostNamesOf(plan('--network', 'internal', '--tls', 'files'));

  it('is accepted when it covers every name, has its key and time left', () => {
    expect(certificateProblems({ certPem: pem('wildcard.crt'), keyPem: pem('wildcard.key'), names, now: NOW })).toEqual([]);
  });

  it('is refused when one module’s name is missing — the others would work and hide it', () => {
    const problems = certificateProblems({ certPem: pem('bare.crt'), keyPem: pem('bare.key'), names, now: NOW });
    expect(problems.join()).toMatch(new RegExp(`does not cover invoicing\\.${DOMAIN.replace(/\./g, '\\.')}`));
  });

  it('is refused with the key of another certificate', () => {
    const problems = certificateProblems({ certPem: pem('wildcard.crt'), keyPem: pem('bare.key'), names, now: NOW });
    expect(problems).toContain(`${KEY_FILE} is not the key of ${CERT_FILE}`);
  });

  it('is refused when it runs out within 30 days, and when it has run out', () => {
    expect(certificateProblems({ certPem: pem('wildcard.crt'), keyPem: pem('wildcard.key'), names, now: Date.parse('2036-11-20T00:00:00Z') }).join()).toMatch(/in less than 30 days/);
    expect(certificateProblems({ certPem: pem('wildcard.crt'), keyPem: pem('wildcard.key'), names, now: Date.parse('2037-01-01T00:00:00Z') }).join()).toMatch(/expired on/);
  });

  it('is refused when it is no certificate at all, or the key is missing', () => {
    expect(certificateProblems({ certPem: 'nope', keyPem: '', names, now: NOW })).toEqual([`${CERT_FILE} is not a PEM certificate`]);
    expect(certificateProblems({ certPem: pem('wildcard.crt'), keyPem: undefined, names, now: NOW })).toContain(`${KEY_FILE} is missing`);
  });
});

describe('writing a company-network stack', () => {
  it('creates a private certificate folder and leaves a missing certificate to be put there', () => {
    const dir = scratch();
    const p = plan('--network', 'internal', '--tls', 'files');
    writeStack(p, dir);
    expect(statSync(join(dir, 'certs')).mode & 0o777).toBe(0o700);
    expect(checkStackCertificate(p, dir).state).toBe('missing');
  });

  it('creates the folder Caddy keeps its authority in', () => {
    const dir = scratch();
    writeStack(plan('--network', 'internal', '--tls', 'internal'), dir);
    expect(statSync(join(dir, CADDY_CA_DIR)).mode & 0o777).toBe(0o700);
  });

  it('refuses a certificate that cannot serve the stack, before writing anything', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'certs'));
    copyFileSync(join(FIXTURES, 'bare.crt'), join(dir, CERT_FILE));
    copyFileSync(join(FIXTURES, 'bare.key'), join(dir, KEY_FILE));
    expect(() => writeStack(plan('--network', 'internal', '--tls', 'files'), dir)).toThrow(/cannot serve this stack:[\s\S]*does not cover/);
    expect(existsSync(join(dir, 'docker-compose.yml'))).toBe(false);
  });

  it('writes the stack around a certificate that fits, put there first', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'certs'));
    copyFileSync(join(FIXTURES, 'wildcard.crt'), join(dir, CERT_FILE));
    copyFileSync(join(FIXTURES, 'wildcard.key'), join(dir, KEY_FILE));
    const p = plan('--network', 'internal', '--tls', 'files');
    writeStack(p, dir);
    expect(checkStackCertificate(p, dir, NOW).state).toBe('ok');
    expect(existsSync(join(dir, 'Caddyfile'))).toBe(true);
  });
});

describe('the setup assistant in the company network', () => {
  const FORM = { customer: 'firma', domain: DOMAIN, modules: ['mod-04-invoice-billing'] };

  it('asks for the network only once the domain needs it, and for the certificate source once the network does', async () => {
    const { previewOf } = await import('../setup.mjs');
    // A name only a network knows: said where the network is chosen, not at the domain.
    expect(previewOf(FORM).errors.map((e: { field: string }) => e.field)).toEqual(['network']);
    expect(previewOf({ ...FORM, network: 'internal' }).errors.map((e: { field: string }) => e.field)).toEqual(['tls']);
    const ok = previewOf({ ...FORM, network: 'internal', tls: 'internal', bind: '10.0.0.5' });
    expect(ok.ok).toBe(true);
    expect(ok.plan).toMatchObject({ network: 'internal', tls: 'internal', bind: '10.0.0.5' });
    expect(previewOf({ ...FORM, network: 'internal', tls: 'internal', bind: 'server1' }).errors.map((e: { field: string }) => e.field)).toEqual(['bind']);
  });

  it('shows the state of the company certificate, and a folder holding only certs/ counts as empty', async () => {
    const { folderState, previewOf } = await import('../setup.mjs');
    const out = scratch();
    expect(previewOf({ ...FORM, network: 'internal', tls: 'files', out }).plan!.certificate.state).toBe('missing');
    mkdirSync(join(out, 'certs'));
    copyFileSync(join(FIXTURES, 'bare.crt'), join(out, CERT_FILE));
    copyFileSync(join(FIXTURES, 'bare.key'), join(out, KEY_FILE));
    expect(folderState(out)).toBe('empty');
    const bad = previewOf({ ...FORM, network: 'internal', tls: 'files', out }).plan!.certificate;
    expect(bad.state).toBe('invalid');
    expect(bad.problems.join()).toMatch(/does not cover/);
  });

  it('reads the choice back from a stack, so changing it later keeps the network', async () => {
    const { generate, loadStack } = await import('../setup.mjs');
    const out = scratch();
    generate({ ...FORM, network: 'internal', tls: 'internal', bind: '10.0.0.5', out });
    expect(loadStack(out).form).toMatchObject({ network: 'internal', tls: 'internal', bind: '10.0.0.5' });
  });

  it('accepts the internet chosen out loud, as the form and a loaded stack both say it', async () => {
    const { previewOf } = await import('../setup.mjs');
    expect(previewOf({ ...FORM, domain: 'erp.firma.at', network: 'public' }).ok).toBe(true);
    expect(previewOf({ ...FORM, network: 'public' }).errors.map((e: { field: string }) => e.field)).toEqual(['network']);
  });

  it('checks a stack over HTTPS trusting exactly its own root, and fails without it', async () => {
    const { checkHealth } = await import('../setup.mjs');
    const { createServer } = await import('node:https');
    const server = createServer({ cert: pem('localhost.crt'), key: pem('localhost.key') }, (req, res) => res.writeHead(req.url === '/api/health' ? 200 : 404).end('{}'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const target = [{ n: 'MOD-04', url: `https://127.0.0.1:${port}` }];
      expect((await checkHealth(target, { ca: pem('localhost.crt') }))[0]).toMatchObject({ ok: true, status: 200 });
      const untrusted = (await checkHealth(target, { ca: pem('bare.crt') }))[0];
      expect(untrusted.ok).toBe(false);
    } finally {
      server.close();
    }
  });
});
