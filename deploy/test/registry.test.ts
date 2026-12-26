/**
 * The registry drift test.
 *
 * modules/registry.json is only useful if it is TRUE. Every fact it states
 * about a module or a service is re-derived here from that package's own
 * server/config.ts — the file that actually reads the environment — and
 * compared. Corrupt any port, service list, constraint or env var in the
 * registry and this suite fails with the exact mismatch.
 *
 * Offline by construction: it reads source files, it does not boot anything.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { keywordsUsed, SUPPORTED_KEYWORDS, validate } from '../lib/json-schema.mjs';
import { modules, peersOf, registry, services, subdomainFor } from '../../modules/registry.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const schema = JSON.parse(readFileSync(`${root}/modules/registry.schema.json`, 'utf8'));

/**
 * Env vars every module reads through the same shared idiom. They are wired by
 * the generator for every module, so the registry does not repeat them
 * per entry — but the drift check must not flag them as undeclared either.
 */
const COMMON_MODULE_ENV = new Set([
  'PORT',
  'NODE_ENV',
  'DATABASE_PATH',
  'SESSION_TTL_HOURS',
  'COOKIE_SECURE',
  'ADMIN_USERNAME',
  'IDENTITY_ORG',
  'IDENTITY_PERMISSION',
  'PLATFORM_SERVICE_TOKEN',
  'PEER_TOKEN',
  'PEER_CALLERS',
]);

/**
 * Constraint flag -> the single env var it stands for.
 *
 * `publishesReportViews` is deliberately absent: it is a property of the
 * module's SCHEMA, not of its environment, so it is re-derived from that
 * module's server/db.ts instead (see the drift block below).
 */
const CONSTRAINT_ENV: Record<string, string> = {
  supportsSso: 'IDENTITY_URL',
  embeddable: 'SHELL_ORIGIN',
  needsPublicBaseUrl: 'PUBLIC_BASE_URL',
  acceptsSourceDb: 'SOURCE_DB_PATH',
};

/** Does this module's own schema create `report_*` views? */
function createsReportViews(id: string): boolean {
  const source = readFileSync(`${root}/modules/${id}/server/db.ts`, 'utf8');
  return /\bCREATE\s+VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?report_/i.test(source);
}

function configSource(group: 'modules' | 'platform', id: string): string {
  return readFileSync(`${root}/${group}/${id}/server/config.ts`, 'utf8');
}

/** Every `env.FOO` / `env.FOO!` identifier a config.ts reads. */
/** Every server source of a service, concatenated — where its scope literals live. */
const serviceSources = new Map<string, string>();
function serviceSource(id: string): string {
  if (!serviceSources.has(id)) {
    const dir = `${root}/platform/${id}/server`;
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    serviceSources.set(id, files.map((f) => readFileSync(`${dir}/${f}`, 'utf8')).join('\n'));
  }
  return serviceSources.get(id)!;
}

/**
 * Does the service ever ask a machine caller for this scope? Scopes are string
 * literals at the route (`requireCaller('orders')`); PS-06's are built from
 * the bucket (`objects:<bucket>`), so only the prefix is a literal there.
 */
function scopeChecked(serviceId: string, scope: string): boolean {
  const source = serviceSource(serviceId);
  if (scope.startsWith('objects:')) return source.includes('`objects:${');
  return source.includes(`'${scope}'`);
}

function envVarsRead(source: string): Set<string> {
  return new Set([...source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1]));
}

/**
 * The `numberFromEnv('PORT', env.PORT, 1234, …)` default a config.ts declares.
 *
 * Deliberately does NOT also accept the older `Number(env.PORT) || 1234`. That
 * shape reads a mistyped port as the default and boots a service nothing can
 * reach, so a config.ts that goes back to it should fail this guard rather
 * than be quietly understood by it.
 */
function portDefault(source: string): number {
  const match = /numberFromEnv\('PORT',\s*env\.PORT,\s*(\d+)/.exec(source);
  if (!match) {
    throw new Error("no numberFromEnv('PORT', …) default found in config.ts");
  }
  return Number(match[1]);
}

const serviceByUrlEnv = new Map(services.map((s: any) => [s.urlEnv, s]));

describe('registry document', () => {
  it('validates against modules/registry.schema.json', () => {
    expect(validate(schema, registry)).toEqual([]);
  });

  it('uses only schema keywords the validator understands', () => {
    const unsupported = [...keywordsUsed(schema)].filter((k) => !SUPPORTED_KEYWORDS.has(k));
    expect(unsupported).toEqual([]);
  });

  it('covers every module directory, exactly once, in catalogue order', () => {
    const ids = modules.map((m: any) => m.id);
    expect(ids).toHaveLength(18);
    expect(new Set(ids).size).toBe(18);
    expect([...ids].sort()).toEqual(ids);
    for (const mod of modules) expect(mod.n).toBe(`MOD-${mod.id.slice(4, 6)}`);
  });

  it('covers every Platform Service, exactly once, in catalogue order', () => {
    const ids = services.map((s: any) => s.id);
    expect(ids).toHaveLength(15);
    expect([...ids].sort()).toEqual(ids);
    for (const svc of services) expect(svc.n).toBe(`PS-${svc.id.slice(3, 5)}`);
  });

  it('gives every module a unique subdomain, port and slug', () => {
    const unique = (values: unknown[]) => new Set(values.map(String)).size === values.length;
    expect(unique(modules.map(subdomainFor))).toBe(true);
    expect(unique(modules.map((m: any) => m.defaultPort))).toBe(true);
    expect(unique(modules.map((m: any) => m.slug))).toBe(true);
  });

  it('references only known service ids, and none twice', () => {
    const known = new Set(services.map((s: any) => s.id));
    for (const mod of modules) {
      const declared = [...mod.services.required, ...mod.services.optional];
      expect(new Set(declared).size, `${mod.id} lists a service twice`).toBe(declared.length);
      for (const id of declared) expect(known, `${mod.id} -> ${id}`).toContain(id);
    }
  });

  it('lets a module be embedded only where a shell has an identity to assert', () => {
    // `embeddable` implies `supportsSso`: what a shell hands a module is the
    // identity PS-01 validated, so a module that does not delegate login has
    // nothing to be handed. The reverse is allowed and deliberate — MOD-08
    // could take an SSO login it will never be framed with.
    for (const mod of modules) {
      if (mod.constraints.embeddable) {
        expect(mod.constraints.supportsSso, `${mod.id} is embeddable but not SSO-capable`).toBe(true);
      }
    }
  });

  it('names a known module, exactly once, in every peer declaration', () => {
    const known = new Set(modules.map((m: any) => m.id));
    for (const mod of modules) {
      const peers = peersOf(mod);
      const ids = peers.map((peer: any) => peer.id);
      expect(new Set(ids).size, `${mod.id} declares a peer twice`).toBe(ids.length);
      for (const id of ids) {
        expect(known, `${mod.id} -> ${id}`).toContain(id);
        expect(id, `${mod.id} declares itself as a peer`).not.toBe(mod.id);
      }
    }
  });

  it('promotes no service to required — platform coupling is opt-in', () => {
    // Every module degrades to noopPlatform when a service URL is unset
    // (server/platform.ts). If that ever stops being true for a module, this
    // assertion is the place to record it — deliberately, with a test change.
    for (const mod of modules) expect(mod.services.required, mod.id).toEqual([]);
  });

  it('gives every service a unique port, route prefix and url env var', () => {
    const unique = (values: unknown[]) => new Set(values.map(String)).size === values.length;
    expect(unique(services.map((s: any) => s.defaultPort))).toBe(true);
    expect(unique(services.map((s: any) => s.routePrefix))).toBe(true);
    expect(unique(services.map((s: any) => s.urlEnv))).toBe(true);
  });
});

describe.each(modules.map((m: any) => [m.id, m] as const))('module %s does not drift', (_id, mod: any) => {
  const source = configSource('modules', mod.id);
  const read = envVarsRead(source);

  it('declares the port its config.ts actually defaults to', () => {
    expect(mod.defaultPort).toBe(portDefault(source));
  });

  it('declares exactly the platform services its config.ts reads URLs for', () => {
    const fromCode = [...read]
      .filter((name) => serviceByUrlEnv.has(name))
      .map((name) => serviceByUrlEnv.get(name)!.id)
      .sort();
    const fromRegistry = [...mod.services.required, ...mod.services.optional].sort();
    expect(fromRegistry).toEqual(fromCode);
  });

  it('declares constraints that match the env vars its config.ts reads', () => {
    for (const [flag, envName] of Object.entries(CONSTRAINT_ENV)) {
      expect(mod.constraints[flag], `${mod.id}.constraints.${flag} vs ${envName}`).toBe(read.has(envName));
    }
  });

  it('declares publishesReportViews iff its db.ts actually creates report_* views', () => {
    // The generator switches a consumer into restricted mode off this flag,
    // so a module claiming a contract it does not publish would silently
    // restrict MOD-08 to a set of views that do not exist.
    expect(
      mod.constraints.publishesReportViews,
      `${mod.id}.constraints.publishesReportViews vs CREATE VIEW report_* in server/db.ts`,
    ).toBe(createsReportViews(mod.id));
  });

  it('declares every module-specific env var its config.ts reads', () => {
    const declared = new Set<string>([
      ...mod.env.required,
      ...mod.env.optional,
      ...mod.env.secrets,
      ...COMMON_MODULE_ENV,
      ...Object.values(CONSTRAINT_ENV),
      ...[...read].filter((name) => serviceByUrlEnv.has(name)),
      ...peersOf(mod).flatMap((peer: any) => [peer.urlEnv, peer.publicUrlEnv].filter(Boolean)),
    ]);
    const undeclared = [...read].filter((name) => !declared.has(name)).sort();
    expect(undeclared, `${mod.id} reads env vars the registry does not declare`).toEqual([]);
  });

  it('reads the URL of every peer module it declares', () => {
    // A declared peer is a real cross-module dependency, so the code must
    // actually read that URL — and a module with no peers declares none.
    // Same for the public origin: declaring one a module never reads would put
    // a variable in a generated .env that changes nothing.
    for (const peer of peersOf(mod)) {
      expect(read, `${mod.id} declares peer ${peer.id} but never reads ${peer.urlEnv}`).toContain(peer.urlEnv);
      if (peer.publicUrlEnv) {
        expect(read, `${mod.id} declares ${peer.publicUrlEnv} but never reads it`).toContain(peer.publicUrlEnv);
      }
    }
  });

  it('declares no env var its config.ts never reads', () => {
    const claimed = [...mod.env.required, ...mod.env.optional, ...mod.env.secrets];
    const phantom = claimed.filter((name: string) => !read.has(name)).sort();
    expect(phantom, `${mod.id} declares env vars no code reads`).toEqual([]);
  });

  it('refuses to boot in production on the shipped service token', () => {
    // The machine token opens the module's /api/platform routes. Left out of
    // the guard, 'dev-service-token' from .env.example booted in production;
    // unset stays allowed (config maps it to undefined) — integration is opt-in.
    if (!read.has('PLATFORM_SERVICE_TOKEN')) return;
    const index = readFileSync(`${root}/modules/${mod.id}/server/index.ts`, 'utf8');
    const guard = index.match(/assertProductionConfig\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
    expect(guard, `${mod.id} server/index.ts guard list`).toContain("name: 'PLATFORM_SERVICE_TOKEN'");
  });

  it('refuses to boot in production on the shipped peer token', () => {
    // PEER_TOKEN opens the module's peer routes (summary, inbox, transfers)
    // to every other module of the stack; the dev default must not reach one.
    if (!read.has('PEER_TOKEN')) return;
    const index = readFileSync(`${root}/modules/${mod.id}/server/index.ts`, 'utf8');
    const guard = index.match(/assertProductionConfig\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
    expect(guard, `${mod.id} server/index.ts guard list`).toContain("name: 'PEER_TOKEN'");
  });

  it('is granted scopes only on services it lists, and only scopes they check', () => {
    // A grant is a credential provision mints; one on a service the module
    // never calls, or for a scope the service never asks for, is a token with
    // no use but abuse.
    const listed = new Set([...mod.services.required, ...mod.services.optional]);
    for (const [serviceId, scopes] of Object.entries(mod.grants as Record<string, string[]>)) {
      expect(listed.has(serviceId), `${mod.id} granted on ${serviceId}, which it does not list`).toBe(true);
      for (const scope of scopes) {
        expect(scopeChecked(serviceId, scope), `${serviceId} never checks ${scope}`).toBe(true);
        // A bucket grant must name the bucket the module actually writes to.
        if (scope.startsWith('objects:')) {
          const bucket = scope.slice('objects:'.length);
          const dir = `${root}/modules/${mod.id}/server`;
          const code = readdirSync(dir, { recursive: true })
            .map(String)
            .filter((f) => f.endsWith('.ts'))
            .map((f) => readFileSync(`${dir}/${f}`, 'utf8'))
            .join('\n');
          expect(code.includes(bucket), `${mod.id} never names bucket ${bucket}`).toBe(true);
        }
      }
    }
  });

  it('holds a grant for every service it lists and reaches with the token', () => {
    // The reverse: a listed service the module calls but holds no grant on
    // would 401 in every provisioned stack. PS-01 is the one exception: a
    // module that only signs people in through it (the SSO redirect) holds
    // no machine credential there.
    const listed = [...mod.services.required, ...mod.services.optional];
    const missing = listed.filter((id: string) => !(id in mod.grants) && id !== 'ps-01-identity');
    expect(missing, `${mod.id} lists services it holds no grant on`).toEqual([]);
  });
});

describe.each(services.map((s: any) => [s.id, s] as const))('service %s does not drift', (_id, svc: any) => {
  const source = configSource('platform', svc.id);
  const read = envVarsRead(source);

  it('declares the port its config.ts actually defaults to', () => {
    expect(svc.defaultPort).toBe(portDefault(source));
  });

  it('declares tickDriven iff its config.ts reads TICK_INTERVAL_MS', () => {
    expect(svc.tickDriven).toBe(read.has('TICK_INTERVAL_MS'));
  });

  it('declares exactly the secrets its config.ts reads', () => {
    const secretish = new Set([
      'SESSION_SECRET',
      'ADMIN_PASSWORD',
      'WEBHOOK_SECRET',
      'INTEGRATION_ENCRYPTION_KEY',
      // PS-04's key for model-connection keys at rest. Losing it does not log
      // anyone out; it makes every stored vendor key unreadable, and each
      // connection has to be given its key again.
      'AI_ENCRYPTION_KEY',
      'SIGNING_SECRET',
      // PS-12's key-store secret. Unlike every other name here, losing this one
      // does not log anyone out — it makes the RSA keys that sign payments
      // undecryptable, and the recovery is a new key exchange with the bank on
      // paper. It must be in the registry so provisioning declares it.
      'EBICS_KEY_SECRET',
      // PS-03's Web Push key (RFC 8292). Rotating it orphans every device
      // subscription in the stack: browsers subscribed to the old public key.
      'VAPID_PRIVATE_KEY',
      // PS-01's first owner. Read once, on the first start, to create the
      // customer's organization; production loads no demo accounts instead.
      'OWNER_PASSWORD',
    ]);
    const fromCode = [...read].filter((name) => secretish.has(name)).sort();
    expect([...svc.secrets].sort()).toEqual(fromCode);
  });

  it('takes its machine callers from SERVICE_CALLERS, never one shared token', () => {
    expect(read.has('SERVICE_CALLERS'), `${svc.id} config.ts reads SERVICE_CALLERS`).toBe(true);
    expect(read.has('SERVICE_TOKEN'), `${svc.id} config.ts still reads a shared SERVICE_TOKEN`).toBe(false);
  });

  it('declares callsModules only where its egress guard can be told about the modules', () => {
    // provision hands the module hosts to callsModules services only, through
    // EGRESS_ALLOW_HOSTS; a flag on a service that never reads it allows nothing.
    if (svc.callsModules) expect(serviceSource(svc.id)).toContain('EGRESS_ALLOW_HOSTS');
  });

  it('brings along only services it reads the URL of, holds a grant on, and that are not opt-in', () => {
    // `uses` puts a service into every stack this one is in (PS-15 -> PS-04);
    // one the code never calls would cost a container for nothing, and an
    // opt-in one would download a model nobody asked for.
    for (const id of (svc.uses ?? []) as string[]) {
      const used = services.find((s: any) => s.id === id);
      expect(used, `${svc.id} uses unknown ${id}`).toBeDefined();
      expect(read.has(used.urlEnv), `${svc.id} config.ts never reads ${used.urlEnv}`).toBe(true);
      expect(svc.grants?.[id]?.length ?? 0, `${svc.id} uses ${id} but holds no grant there`).toBeGreaterThan(0);
      expect(used.optIn, `${svc.id} brings opt-in ${id} along`).toBeFalsy();
    }
  });

  it('is granted scopes only on services that check them', () => {
    for (const [serviceId, scopes] of Object.entries((svc.grants ?? {}) as Record<string, string[]>)) {
      for (const scope of scopes) expect(scopeChecked(serviceId, scope), `${serviceId} never checks ${scope}`).toBe(true);
    }
  });
});

describe('service callers', () => {
  it('carry one identical server/callers.ts in every service', () => {
    // The parser and the constant-time check are security code; a service
    // with a drifted copy is the one an audit would miss.
    const reference = readFileSync(`${root}/platform/${services[0].id}/server/callers.ts`, 'utf8');
    for (const svc of services) {
      expect(readFileSync(`${root}/platform/${svc.id}/server/callers.ts`, 'utf8'), svc.id).toBe(reference);
    }
  });
});

describe('marketing catalogue stays in sync', () => {
  const source = readFileSync(`${root}/src/data/modules.ts`, 'utf8');

  it('has copy for every registry module and no orphans', () => {
    const keys = [...source.matchAll(/^ {2}'(mod-[a-z0-9-]+)': \{$/gm)].map((m) => m[1]);
    expect(keys).toEqual(modules.map((m: any) => m.id));
  });

  it('carries no structural field of its own', () => {
    // n / slug / folder / title / scope / source come from the registry now.
    // A stray literal here would be a second source of truth.
    // A string literal (as opposed to `n: mod.n`) would be a second source.
    for (const field of ['n', 'slug', 'folder', 'title', 'scope']) {
      const stray = source.match(new RegExp(`^ {4}${field}: ['\`]`, 'gm'));
      expect(stray, `src/data/modules.ts re-declares ${field}`).toBeNull();
    }
  });
});

/**
 * The Platform Services catalogue drifted where the module one could not: it is
 * hand-written copy with no structural tie to the registry, and it fell six
 * services behind — the public site advertised five while eleven shipped.
 * `src/data/platform.ts` now self-checks at build time; this is the same check
 * in the suite, so the failure arrives from `npm test` too and names the
 * service that was forgotten.
 */
describe('public Platform Services catalogue stays in sync', () => {
  const source = readFileSync(`${root}/src/data/platform.ts`, 'utf8');
  const listed = [...source.matchAll(/^ {4}folder: '(ps-[a-z0-9-]+)',$/gm)].map((m) => m[1]);

  it('lists every Platform Service in the registry, exactly once, in order', () => {
    expect(listed).toEqual(services.map((s: any) => s.id));
  });

  it('gives each one the port the registry declares', () => {
    const ports = [...source.matchAll(/^ {4}port: (\d+),$/gm)].map((m) => Number(m[1]));
    expect(ports).toEqual(services.map((s: any) => s.defaultPort));
  });
  // A service page that NAMES its consumers ("MOD-04 …, MOD-13 …") is a claim
  // the registry can check: exactly the modules that declare the service. The
  // PS-10 page once named three modules that never called it, and PS-11's
  // missed two that did. Pages saying "every/any module" make no such claim.
  it.each(['en', 'de'] as const)('names exactly the modules that use a service, where it names them (%s)', (lang) => {
    const translations = readFileSync(`${root}/src/i18n/translations.ts`, 'utf8');
    const block = lang === 'en' ? translations.slice(0, translations.indexOf("de: {")) : translations.slice(translations.indexOf("de: {"));
    for (const service of services) {
      const slug = service.id.replace(/^ps-\d+-/, '');
      const line = new RegExp(`'svc\\.${slug}\\.consumers':\\s*'([^']*)'`).exec(block)?.[1] ?? '';
      const named = [...line.matchAll(/MOD-(\d{2})/g)].map((m) => `MOD-${m[1]}`).sort();
      if (named.length === 0) continue;
      const declared = modules
        .filter((m: any) => [...m.services.required, ...m.services.optional].includes(service.id))
        .map((m: any) => m.n)
        .sort();
      expect(named, `${service.id} consumers (${lang})`).toEqual(declared);
    }
  });
});

/**
 * The site translates itself by swapping `[data-i18n]` text against a
 * dictionary, and `applyLang` silently skips a key it cannot find. That makes a
 * missing translation invisible — it renders as English text, not as an error,
 * which is exactly how the catalogues stayed untranslated unnoticed. Every key
 * the catalogue pages render must therefore exist in BOTH languages.
 *
 * `api` is deliberately absent: the endpoint lists are code, identical in every
 * language, and carry no key.
 */
describe('catalogue copy is translated in every language', () => {
  const dict = readFileSync(`${root}/src/i18n/translations.ts`, 'utf8');
  const deAt = dict.indexOf('\n  de: {');
  expect(deAt).toBeGreaterThan(0);
  const blocks = { en: dict.slice(dict.indexOf('\n  en: {'), deAt), de: dict.slice(deAt) };

  const platformSource = readFileSync(`${root}/src/data/platform.ts`, 'utf8');
  const serviceSlugs = [...platformSource.matchAll(/^ {4}slug: '([a-z0-9-]+)',$/gm)].map((m) => m[1]);
  // Both lists are uniform in length; derive the counts rather than assume them.
  const respCounts = [...platformSource.matchAll(/responsibilities: \[([\s\S]*?)\n {4}\]/g)].map(
    (m) => m[1].split('\n').filter((l) => l.trim().startsWith("'")).length,
  );
  const modulesSource = readFileSync(`${root}/src/data/modules.ts`, 'utf8');
  const featCounts = [...modulesSource.matchAll(/features: \[([\s\S]*?)\n {4}\]/g)].map(
    (m) => m[1].split('\n').filter((l) => l.trim().startsWith("'")).length,
  );

  const required = [
    // Rendered by Platform.astro (landing), platform.astro and platform/[slug].
    ...serviceSlugs.flatMap((slug, i) => [
      `svc.${slug}.title`,
      `svc.${slug}.purpose`,
      `svc.${slug}.overview`,
      `svc.${slug}.consumers`,
      ...Array.from({ length: respCounts[i] ?? 0 }, (_, r) => `svc.${slug}.resp.${r}`),
    ]),
    // Rendered by Platform.astro (landing), modules.astro and modules/[slug].
    ...modules.flatMap((m: any, i: number) => [
      `mod.${m.slug}.title`,
      `mod.${m.slug}.body`,
      `mod.${m.slug}.overview`,
      `mod.${m.slug}.scope`,
      ...Array.from({ length: featCounts[i] ?? 0 }, (_, f) => `mod.${m.slug}.feat.${f}`),
    ]),
  ];

  it.each(['en', 'de'] as const)('%s has copy for every catalogue string', (lang) => {
    const missing = required.filter((key) => !blocks[lang].includes(`'${key}':`));
    expect(missing, `missing ${lang} translations`).toEqual([]);
  });

  it('derived a key set that covers every service and all 18 modules', () => {
    expect(serviceSlugs).toHaveLength(services.length);
    expect(respCounts).toHaveLength(services.length);
    expect(featCounts).toHaveLength(modules.length);
    expect(respCounts.every((n) => n > 0) && featCounts.every((n) => n > 0)).toBe(true);
  });
});

/**
 * The page chrome around those catalogues — headers, card labels, detail-page
 * section titles and buttons — is translated the same way and fails the same
 * silent way. Every literal `data-i18n="…"` in the catalogue templates must
 * resolve, in both languages.
 */
describe('catalogue page chrome is translated in every language', () => {
  const dict = readFileSync(`${root}/src/i18n/translations.ts`, 'utf8');
  const deAt = dict.indexOf('\n  de: {');
  const blocks = { en: dict.slice(dict.indexOf('\n  en: {'), deAt), de: dict.slice(deAt) };

  const templates = [
    'src/components/Platform.astro',
    'src/layouts/SubPage.astro',
    'src/pages/platform.astro',
    'src/pages/modules.astro',
    'src/pages/platform/[slug].astro',
    'src/pages/modules/[slug].astro',
  ];
  // Literal keys only — the templated ones (`svc.${slug}.title`) are covered
  // by the suite above, which derives them from the data.
  const keys = new Set<string>();
  for (const file of templates) {
    const src = readFileSync(`${root}/${file}`, 'utf8');
    for (const m of src.matchAll(/data-i18n(?:-html)?="([a-zA-Z0-9._-]+)"/g)) keys.add(m[1]);
    // The i18n={{ … }} prop passed to SubPage.
    for (const m of src.matchAll(/(?:sectionName|eyebrow|heading|lead): '([a-zA-Z0-9._-]+)'/g)) keys.add(m[1]);
  }

  it('found the chrome keys at all', () => {
    expect(keys.size).toBeGreaterThan(20);
  });

  it.each(['en', 'de'] as const)('%s resolves every literal data-i18n key', (lang) => {
    const missing = [...keys].filter((key) => !blocks[lang].includes(`'${key}':`)).sort();
    expect(missing, `missing ${lang} translations`).toEqual([]);
  });
});

/**
 * The shared client package is the documented way a module reaches a service.
 * A service without a client is a service modules must hand-roll `fetch` for —
 * exactly the duplication the package exists to remove — so a new PS-xx that
 * arrives without one fails here.
 */
describe('platform clients cover the catalogue', () => {
  const index = readFileSync(`${root}/platform/clients/src/index.ts`, 'utf8');
  const exported = new Set([...index.matchAll(/export \{ (\w+Client) \}/g)].map((m) => m[1]));

  // Every client lives in platform/clients/src/<name>.ts and is re-exported
  // from index.ts. The file name is the service's subject: ps-02-workflow-engine
  // → workflow.ts, ps-06-file-storage → files.ts.
  const clientModules = [...index.matchAll(/from '\.\/(\w+)\.js'/g)].map((m) => m[1]);

  it.each(services.map((s: any) => [s.id] as const))('%s has a client module', (id) => {
    const subject = id.replace(/^ps-\d+-/, '').split('-')[0];
    expect(
      clientModules.filter((m) => m.startsWith(subject)),
      `no client module in platform/clients/src for ${id} (expected one named after "${subject}")`,
    ).not.toHaveLength(0);
  });

  it('exports exactly as many service clients as the registry has services', () => {
    expect(exported.size).toBe(services.length);
  });
});

describe('what one module may ask another', () => {
  it('lets only the shells sign people in, and says so in the registry', () => {
    // A shell is a module that shows others in its own page: it knows their public address.
    const all = modules as { id: string; peers?: { scopes?: string[]; optional: { publicUrlEnv?: string }[] } }[];
    const signsIn = all.filter((m) => m.peers?.scopes?.includes('session')).map((m) => m.id);
    const shells = all.filter((m) => m.peers?.optional.some((p) => p.publicUrlEnv)).map((m) => m.id);
    expect(signsIn).toEqual(shells);
    expect(signsIn).toEqual(['mod-15-workspace', 'mod-16-mosaic']);
  });

  it('lets the directory alone end somebody’s employment, and gives it nothing else', () => {
    const all = modules as { id: string; peers?: { scopes?: string[]; optional: { id: string }[] } }[];
    const ends = all.filter((m) => m.peers?.scopes?.includes('employment'));
    expect(ends.map((m) => [m.id, m.peers!.scopes, m.peers!.optional.map((p) => p.id)])).toEqual([['mod-05-employee-directory', ['employment'], ['mod-11-time-tracking']]]);
  });
});
