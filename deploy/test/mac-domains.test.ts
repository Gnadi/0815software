/**
 * One MAC domain per kind of token, in every module.
 *
 * A module signs several kinds of token with the one SESSION_SECRET: its staff
 * session (`auth.ts`), shell handoff tickets (`handoff.ts`), and links it
 * hands to people outside — embed links, cart cookies, order and offer links,
 * ticket lookups, share grants (`tokens.ts`, `shares.ts`). An HMAC says
 * nothing about WHICH kind it was made for. If two kinds MAC the same text, a
 * token of one is a valid token of the other; and a kind that MACs its bare
 * payload can be forged by any other kind whose payload an outsider can
 * choose. Most modules' sessions were MACed bare until this suite existed.
 *
 * So every HMAC in module server code must write its domain into the call —
 * `createHmac(…).update(\`<domain>.…\`)` or `<domain>:` — and no two calls in
 * one module may share a domain. Reading the source rather than running it is
 * deliberate: a new kind of token is exactly the code nobody has a test for
 * yet. Offline by construction.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modules } from '../../modules/registry.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.(ts|mjs)$/.test(name) ? [path] : [];
  });
}

interface Mac {
  file: string;
  /** The literal domain the MACed text starts with, or null when it has none. */
  domain: string | null;
  call: string;
}

/** Every `createHmac(...)` in a module's server code, and the domain its input starts with. */
function macsIn(moduleDir: string): Mac[] {
  const found: Mac[] = [];
  for (const file of sources(join(moduleDir, 'server'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/createHmac\(/g)) {
      // The statement the call is in: far enough to reach `.update(`, not into the next one.
      const rest = text.slice(match.index, match.index + 300);
      const update = /\.update\(\s*([\s\S]{0,40})/.exec(rest);
      const arg = update?.[1] ?? '';
      const domain = /^`([a-z][a-z-]*)[.:]/.exec(arg)?.[1] ?? null;
      found.push({ file: relative(moduleDir, file), domain, call: rest.split('\n')[0]! });
    }
  }
  return found;
}

describe('every HMAC a module computes has a domain of its own', () => {
  for (const mod of modules as { id: string }[]) {
    const dir = join(root, 'modules', mod.id);
    const macs = macsIn(dir);

    it(`${mod.id}: writes a literal domain into every HMAC input`, () => {
      const bare = macs.filter((m) => m.domain === null).map((m) => `${m.file}: ${m.call}`);
      expect(bare, 'an HMAC over a bare payload can collide with another token kind').toEqual([]);
    });

    it(`${mod.id}: never uses one domain for two kinds of token`, () => {
      const seen = new Map<string, string>();
      const shared: string[] = [];
      for (const { domain, file } of macs) {
        if (domain === null) continue;
        if (seen.has(domain)) shared.push(`${domain}: ${seen.get(domain)} and ${file}`);
        else seen.set(domain, file);
      }
      expect(shared).toEqual([]);
    });

    it(`${mod.id}: signs its session in the session domain`, () => {
      expect(macs.find((m) => m.file === join('server', 'auth.ts'))?.domain).toBe('session');
    });
  }

  it('finds the token kinds it is meant to find', () => {
    // A guard that matched nothing would pass everywhere; pin a few real ones.
    const domains = (id: string) => macsIn(join(root, 'modules', id)).map((m) => m.domain).sort();
    expect(domains('mod-03-inventory-management')).toEqual(['handoff', 'mcp-key', 'session', 'subject-export']);
    expect(domains('mod-07-storefront')).toEqual(['cart', 'order', 'session', 'subject-export']);
    expect(domains('mod-08-reporting-suite')).toEqual(['embed', 'handoff', 'mcp-key', 'session', 'subject-export']);
    expect(domains('mod-09-document-management')).toEqual(['session', 'share-grant', 'subject-export']);
    expect(domains('mod-12-support-tickets')).toEqual(['handoff', 'mail-seen', 'mcp-key', 'session', 'subject-export', 'ticket']);
    expect(domains('mod-13-offers')).toEqual(['handoff', 'mcp-key', 'offer', 'session', 'subject-export']);
  });

  it('would catch a bare HMAC and a shared domain', () => {
    // The parser itself, on text shaped like the bugs it exists for.
    const bare = /^`([a-z][a-z-]*)[.:]/.exec('payload).digest(');
    expect(bare).toBeNull();
    expect(/^`([a-z][a-z-]*)[.:]/.exec('`session.${payload}`')?.[1]).toBe('session');
    expect(/^`([a-z][a-z-]*)[.:]/.exec('`${expiry}.${actor}`')).toBeNull();
  });
});
