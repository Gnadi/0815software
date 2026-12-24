/**
 * The company's language (docs/LANGUAGES.md): `--language` reaches everything
 * in the stack that writes to people, and what the stack says about itself —
 * alerts, backups, written in English by the generator — is known to PS-03 in
 * every language, so no administrator's phone mixes two.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { languages, services } from '../../modules/registry.mjs';
import { flagsOf, parseArgs, planStack, renderAlerts, renderCompose, renderManifest, renderReadme, TLS_MODES } from '../provision.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const codes = languages.map((l) => l.code);
const BASE = ['--customer', 'firma', '--domain', 'erp.firma.at', '--modules', 'mod-04-invoice-billing,mod-18-ai-agents', '--out', '/tmp/unused', '--all-services'];
const plan = (...extra: string[]) => planStack(parseArgs([...BASE, ...extra]), { secret: () => 's'.repeat(64) });
const writers: string[] = services.filter((s) => s.writesToPeople).map((s) => s.id);

describe('--language', () => {
  it('sets DEFAULT_LANGUAGE for every module and every service that writes to people, and for no other', () => {
    const p = plan('--language', 'de');
    for (const m of p.modules) expect([m.mod.id, m.env.DEFAULT_LANGUAGE]).toEqual([m.mod.id, 'de']);
    expect(p.services.filter((s: any) => s.env.DEFAULT_LANGUAGE === 'de').map((s: any) => s.service.id).sort()).toEqual([...writers].sort());
    expect(p.services.filter((s: any) => 'DEFAULT_LANGUAGE' in s.env)).toHaveLength(writers.length);
    expect(renderCompose(p, '../..').match(/DEFAULT_LANGUAGE: "?de"?$/gm)).toHaveLength(p.modules.length + writers.length);
    expect(renderReadme(p)).toMatch(/## Language[\s\S]*\*\*Deutsch\*\*/);
  });

  it('is English unless said, and stays what it was when the stack is provisioned again', () => {
    expect(plan().modules[0]!.env.DEFAULT_LANGUAGE).toBe('en');
    expect(flagsOf(JSON.parse(renderManifest(plan('--language', 'de'))))).toContainEqual(['--language', 'de']);
  });

  it('refuses a language nobody translated', () => {
    expect(() => parseArgs([...BASE, '--language', 'xx'])).toThrow(/--language "xx" must be one of: en, de/);
  });
});

describe('the registry', () => {
  it('names the services that write to people: those with a language of their own', () => {
    const own = readdirSync(join(root, 'platform')).filter((d) => existsSync(join(root, 'platform', d, 'server/language.ts')));
    expect([...writers].sort()).toEqual(own.sort());
  });

  it('lists the languages there are, in every service and in the modules', async () => {
    for (const dir of [...writers.map((id) => `platform/${id}`), 'modules/mod-03-inventory-management']) {
      const { LANGUAGES } = (await import(join(root, dir, 'shared/locales/index.ts'))) as { LANGUAGES: Record<string, { name: string }> };
      expect([dir, Object.entries(LANGUAGES).map(([code, l]) => ({ code, name: l.name }))]).toEqual([dir, languages]);
    }
  });
});

describe.each(codes.slice(1))('the services in "%s"', (code) => {
  const read = async (id: string) => (await import(join(root, 'platform', id, 'shared/locales', `${code}.ts`))).default as { messages: Record<string, unknown>; server: Record<string, string> };

  it('PS-03 knows every alert the generator writes and every title the backup sends', async () => {
    const { translatorFor } = await import(join(root, 'platform/ps-03-notification-hub/shared/locales/index.ts'));
    const { said } = (await translatorFor(code)) as { said: (text: string) => string };
    const texts = new Set<string>();
    for (const tls of TLS_MODES) {
      const alerts: string = renderAlerts(plan('--local-model', 'qwen3.5-4b', ...(tls === 'acme' ? [] : ['--network', 'internal', '--tls', tls])));
      for (const m of alerts.matchAll(/^\s+(?:summary|description): (".*")$/gm)) {
        // As Alertmanager sends it: the labels filled in.
        texts.add((JSON.parse(m[1]!) as string).replace(/\{\{ \$labels\.\w+ \}\}/g, 'http://x:1/'));
      }
      expect(alerts.match(/^\s+(?:summary|description):/gm)).toHaveLength([...alerts.matchAll(/^\s+(?:summary|description): (".*")$/gm)].length);
    }
    const backup = readFileSync(join(root, 'deploy/backup.mjs'), 'utf8');
    const titles = [...backup.matchAll(/'(Nightly backup [^']+)'/g)].map((m) => m[1]!);
    expect(titles.length).toBeGreaterThanOrEqual(2);
    for (const title of titles) texts.add(title);
    expect(texts.size).toBeGreaterThan(40);
    expect([...texts].filter((text) => said(text) === text)).toEqual([]);
  });

  it('say one thing in one way', async () => {
    const seen = new Map<string, string>();
    for (const id of writers) {
      const { messages, server } = await read(id);
      for (const [key, value] of [...Object.entries(messages), ...Object.entries(server)]) {
        const said = JSON.stringify(value);
        expect([id, key, seen.get(key) ?? said]).toEqual([id, key, said]);
        seen.set(key, said);
      }
    }
  });
});

describe('German', () => {
  it('addresses its reader formally', async () => {
    for (const id of writers) {
      const de = (await import(join(root, 'platform', id, 'shared/locales/de.ts'))).default as { messages: object; server: object };
      const all = [...Object.values(de.messages), ...Object.values(de.server)].map((v) => (typeof v === 'string' ? v : Object.values(v as object).join(' / ')));
      expect(all.filter((s) => /\b(du|dich|dir|dein|deine[mnrs]?)\b/i.test(s))).toEqual([]);
    }
  });
});
