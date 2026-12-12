/**
 * The outbound list (EGRESS in provision.mjs, docs/NETWORK.md) held to the
 * code. A company network opens its firewall from this list; a host the code
 * calls but the list leaves out is a feature that silently fails there, and an
 * auditor reading the list would be told something untrue.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EGRESS, egressOf, parseArgs, planStack, renderReadme } from '../provision.mjs';

const PLATFORM = fileURLToPath(new URL('../../platform/', import.meta.url));
const MODULES = fileURLToPath(new URL('../../modules/', import.meta.url));
const registry = JSON.parse(readFileSync(fileURLToPath(new URL('../../modules/registry.json', import.meta.url)), 'utf8'));

/** Hosts named in the code that are not called: links and identifiers, each with why. */
const NOT_CALLED: Record<string, string> = {
  'schema.org': 'the @context of a Teams card, an identifier inside the JSON',
  'opensource.googleblog.com': 'a licence link in the model catalogue',
  'huggingface.co': 'licence links in the model catalogue; the engine downloads from its own registry',
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

function codeOf(serviceId: string): string {
  return sources(join(PLATFORM, serviceId, 'server')).map((file) => readFileSync(file, 'utf8')).join('\n');
}

function hostsNamedBy(serviceId: string): Set<string> {
  const hosts = new Set<string>();
  for (const [, host] of codeOf(serviceId).matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})/g)) {
    // RFC 2606/6761 names are examples by definition: nothing is ever sent there.
    if (/(^|\.)(example(\.(com|net|org))?|invalid|test|localhost)$/.test(host)) continue;
    if (host in NOT_CALLED) continue;
    hosts.add(host);
  }
  return hosts;
}

/** `*.myshopify.com` covers the example shop a provider template names. */
const covers = (pattern: string, host: string) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : pattern === host);

const listed = (serviceId: string) => new Set((EGRESS as Record<string, { hosts: string[] }[]>)[serviceId]?.flatMap((e) => e.hosts) ?? []);
const serviceIds: string[] = registry.services.map((s: { id: string }) => s.id);

describe('the outbound list', () => {
  it('has an entry for every service — an empty one is a decision, a missing one is not', () => {
    expect(Object.keys(EGRESS).sort()).toEqual([...serviceIds].sort());
  });

  it.each(serviceIds)('names every host %s calls', (id) => {
    const missing = [...hostsNamedBy(id)].filter((host) => ![...listed(id)].some((pattern) => covers(pattern, host)));
    expect(missing, `add these to EGRESS['${id}'] in deploy/provision.mjs`).toEqual([]);
  });

  it('lists only hosts some code names — except the model registry, which the engine reaches', () => {
    for (const id of serviceIds) {
      const code = codeOf(id);
      // Push services are a host list, not URLs; Ollama's registry is the engine's, not PS-14's code.
      const stale = [...listed(id)].filter((host) => host !== 'registry.ollama.ai' && !code.includes(host.replace(/^\*\./, '')));
      expect(stale, `EGRESS['${id}'] lists hosts no code calls`).toEqual([]);
    }
  });
});

describe('the modules', () => {
  // A module talks to services only (CLAUDE.md); the list above stays complete
  // only while no module calls out on its own.
  it.each(registry.modules.map((m: { id: string }) => m.id) as string[])('%s names no outside host', (id: string) => {
    const named = sources(join(MODULES, id, 'server'))
      .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})/g)].map((m) => m[1]))
      .filter((host) => !/(^|\.)(example(\.(com|net|org))?|invalid|test|localhost)$/.test(host) && host !== 'sqlite.org');
    expect(named).toEqual([]);
  });
});

describe('the list in a stack', () => {
  const plan = (...extra: string[]) =>
    planStack(parseArgs(['--customer', 'a', '--domain', 'erp.firma.at', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/x', ...extra]), { secret: () => 's'.repeat(64) });

  it('names Let’s Encrypt only where it signs, and Resend only where it sends', () => {
    const hosts = (p: ReturnType<typeof plan>) => egressOf(p).flatMap((r: { hosts: string[] }) => r.hosts);
    expect(hosts(plan())).toContain('acme-v02.api.letsencrypt.org');
    expect(hosts(plan())).not.toContain('api.resend.com');
    expect(hosts(plan('--mail', 'resend'))).toContain('api.resend.com');
    const internal = plan('--domain', 'erp.firma.internal', '--network', 'internal', '--tls', 'internal');
    expect(hosts(internal)).not.toContain('acme-v02.api.letsencrypt.org');
    expect(renderReadme(internal)).toMatch(/## What leaves the network[\s\S]*Nothing below is needed for the modules to work/);
  });

  it('names the image registry only where images are pulled', () => {
    const hosts = (p: ReturnType<typeof plan>) => egressOf(p).flatMap((r: { hosts: string[] }) => r.hosts);
    expect(hosts(plan())).not.toContain('ghcr.io');
    expect(hosts(plan('--image-version', '1.2.3'))).toContain('ghcr.io');
  });
});
