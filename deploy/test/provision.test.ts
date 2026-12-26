/**
 * Unit tests for deploy/provision.mjs. Offline, no Docker: everything below
 * the CLI is a pure function of the options, so the interesting behaviour —
 * which services a selection needs, when the ticker earns its place, that no
 * secret is ever a default or reused, the mod-08 source-database rules, and
 * the refusal to clobber — is tested directly.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildContextFor,
  carryOver,
  envPrefix,
  flagsOf,
  generateSecrets,
  newSecret,
  parseArgs,
  PLACEHOLDER,
  planStack,
  renderAll,
  RETENTION_SETTINGS,
  renderCaddyfile,
  renderCompose,
  renderEnv,
  renderManifest,
  renderReadme,
  writeStack,
  browserMemoryMb,
} from '../provision.mjs';
import { services as registryServices } from '../../modules/registry.mjs';

/** The dev defaults every service's boot guard refuses in production. */
const KNOWN_DEFAULTS = [
  'dev-secret-change-me',
  'change-me',
  'CHANGE-ME',
  'FILL-ME-IN',
  'admin',
  'agent',
  'dev-service-token',
  'dev-webhook-secret',
  'dev-intake-secret',
  '0'.repeat(64),
];

const BASE = ['--customer', 'blaustern', '--domain', 'blaustern.example.com', '--out', '/tmp/unused'];
const args = (...extra: string[]) => parseArgs([...BASE, ...extra]);
const twoModules = () => args('--modules', 'mod-04-invoice-billing,mod-13-offers');

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'provision-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseArgs', () => {
  it('accepts the documented invocation', () => {
    const options = twoModules();
    expect(options).toMatchObject({
      customer: 'blaustern',
      org: 'blaustern',
      domain: 'blaustern.example.com',
      moduleIds: ['mod-04-invoice-billing', 'mod-13-offers'],
      allServices: false,
      force: false,
    });
  });

  it('defaults the identity org to the customer slug and allows an override', () => {
    expect(twoModules().org).toBe('blaustern');
    expect(args('--modules', 'mod-13-offers', '--org', 'blaustern-at').org).toBe('blaustern-at');
  });

  it('rejects a missing required option', () => {
    expect(() => parseArgs(['--customer', 'x'])).toThrow(/missing --modules/);
    expect(() => parseArgs(['--modules', 'mod-13-offers'])).toThrow(/missing --customer/);
  });

  it('rejects a malformed customer, domain and org', () => {
    expect(() => parseArgs(['--customer', 'Blau Stern', '--modules', 'mod-13-offers', '--domain', 'a.example', '--out', '/x'])).toThrow(
      /lowercase slug/,
    );
    expect(() => args('--modules', 'mod-13-offers') && parseArgs(['--customer', 'x', '--modules', 'mod-13-offers', '--domain', 'not-a-host', '--out', '/x'])).toThrow(
      /not a hostname/,
    );
  });

  it('rejects an unknown argument and an option with no value', () => {
    expect(() => args('--modules', 'mod-13-offers', '--nope')).toThrow(/unknown argument "--nope"/);
    expect(() => parseArgs([...BASE, '--modules'])).toThrow(/--modules needs a value/);
  });

  it('reports an unknown module id with the list of known ones', () => {
    expect(() => planStack(args('--modules', 'mod-99-nonexistent'))).toThrow(/unknown module "mod-99-nonexistent"/);
  });

  it('rejects the same module selected twice', () => {
    expect(() => planStack(args('--modules', 'mod-13-offers,mod-13-offers'))).toThrow(/selected twice/);
  });
});

describe('service resolution', () => {
  const idsOf = (plan: any) => plan.services.map((s: any) => s.service.id);

  it('brings up only the services mod-04 + mod-13 reference', () => {
    expect(idsOf(planStack(twoModules()))).toEqual([
      'ps-01-identity',
      'ps-03-notification-hub',
      'ps-04-ai-platform',
      // …and may collect supplier invoices from a mailbox.
      'ps-05-integration-hub',
      'ps-06-file-storage',
      'ps-07-audit-log',
      'ps-08-payments',
      'ps-10-number',
      'ps-11-customers',
      'ps-12-banking',
      // MOD-04 reads invoices through PS-15, which brings PS-04 for what only a model reads.
      'ps-15-document-reading',
    ]);
  });

  it('brings up every service with --all-services', () => {
    const all = idsOf(planStack(args('--modules', 'mod-04-invoice-billing,mod-13-offers', '--all-services')));
    // Every service but the opt-in ones (PS-14), which only their own flag brings.
    expect(all).toEqual(registryServices.filter((s: any) => !s.optIn).map((s: any) => s.id));
    expect(all).toContain('ps-02-workflow-engine');
  });

  it('brings up one service for a one-service module', () => {
    expect(idsOf(planStack(args('--modules', 'mod-01-customer-portal')))).toEqual(['ps-07-audit-log']);
    // The shop also tells its staff of new orders through PS-03, and puts
    // their writes on the PS-07 trail.
    expect(idsOf(planStack(args('--modules', 'mod-07-storefront')))).toEqual(['ps-03-notification-hub', 'ps-07-audit-log', 'ps-08-payments']);
  });

  it('never pulls in PS-01 for a module that cannot use SSO', () => {
    // mod-01 and mod-07 keep their own identity model by explicit decision.
    for (const id of ['mod-01-customer-portal', 'mod-07-storefront', 'mod-09-document-management']) {
      const plan = planStack(args('--modules', id));
      expect(idsOf(plan)).not.toContain('ps-01-identity');
      expect(Object.keys(plan.modules[0].env)).not.toContain('IDENTITY_URL');
      expect(Object.keys(plan.modules[0].env)).not.toContain('IDENTITY_ORG');
    }
  });

  it('wires IDENTITY_URL for an SSO module and only then', () => {
    const plan = planStack(args('--modules', 'mod-13-offers,mod-09-document-management'));
    const [offers, documents] = plan.modules;
    expect(offers.env.IDENTITY_URL).toBe('http://ps01:4001');
    expect(offers.env.IDENTITY_ORG).toBe('${IDENTITY_ORG}');
    expect(documents.env.IDENTITY_URL).toBeUndefined();
  });

  it('points every wired URL at an internal container, not the public domain', () => {
    for (const { env } of planStack(twoModules()).modules) {
      for (const [name, value] of Object.entries(env)) {
        if (!name.endsWith('_URL') || name === 'PUBLIC_BASE_URL') continue;
        // Platform Services are ps01..ps11; a peer module is its subdomain.
        expect(value, name).toMatch(/^http:\/\/(ps\d\d|[a-z][a-z0-9-]*):\d{4}$/);
        expect(value, name).not.toContain('blaustern.example.com');
      }
    }
  });

  it('wires a declared peer module only when it is in the same stack', () => {
    const both = planStack(twoModules());
    const invoicing = both.modules.find((m: any) => m.mod.id === 'mod-04-invoice-billing')!;
    expect(invoicing.env.OFFERS_URL).toBe('http://offers:3013');
    expect(invoicing.peers.map((p: any) => p.id)).toEqual(['mod-13-offers']);

    // Licensed MOD-04 alone: no OFFERS_URL, so it behaves exactly as before.
    const alone = planStack(args('--modules', 'mod-04-invoice-billing'));
    expect(alone.modules[0].env.OFFERS_URL).toBeUndefined();
    expect(alone.modules[0].peers).toEqual([]);
    expect(renderCompose(alone, '..')).not.toContain('OFFERS_URL');
  });

  it('makes the bridged module a compose dependency', () => {
    const compose = renderCompose(planStack(twoModules()), '..');
    // invoicing depends on offers, so the bridge target is up first.
    expect(compose).toMatch(/invoicing:[\s\S]*?depends_on:[\s\S]*?- "offers"/);
  });

  it('sets PUBLIC_BASE_URL to the external URL where the registry demands one', () => {
    const plan = planStack(twoModules());
    const offers = plan.modules.find((m: any) => m.mod.id === 'mod-13-offers')!;
    const invoicing = plan.modules.find((m: any) => m.mod.id === 'mod-04-invoice-billing')!;
    expect(offers.env.PUBLIC_BASE_URL).toBe('https://offers.blaustern.example.com');
    expect(invoicing.env.PUBLIC_BASE_URL).toBeUndefined();
  });

  it('puts persisted directories on the mounted volume', () => {
    const plan = planStack(args('--modules', 'mod-09-document-management,mod-01-customer-portal'));
    const byId = new Map<string, Record<string, string>>(plan.modules.map((m: any) => [m.mod.id, m.env]));
    expect(byId.get('mod-09-document-management')!.STORAGE_DIR).toBe('/data/storage');
    expect(byId.get('mod-01-customer-portal')!.DOCUMENTS_DIR).toBe('/data/documents');
  });
});

describe('ticker inclusion', () => {
  it('runs a ticker when the stack contains a tick-driven service', () => {
    const plan = planStack(twoModules());
    expect(plan.needsTicker).toBe(true);
    // PS-03, PS-05, PS-08 and PS-12 tick; PS-01/06/07/10/11 do not.
    expect(plan.tickTargets.map((s: any) => s.n)).toEqual(['PS-03', 'PS-05', 'PS-08', 'PS-12']);
    expect(renderCompose(plan, '..')).toContain('ticker:');
  });

  it('runs no ticker when nothing in the stack ticks', () => {
    const plan = planStack(args('--modules', 'mod-01-customer-portal'));
    expect(plan.needsTicker).toBe(false);
    expect(plan.tickTargets).toEqual([]);
    expect(renderCompose(plan, '..')).not.toContain('ticker:');
  });

  it('one service that never answers does not stop the others’ clocks', async () => {
    const compose = renderCompose(planStack(twoModules()), '..');
    const ticker = compose.slice(compose.indexOf('\n  ticker:'));
    const script = (JSON.parse(/command:\n\s+- (".*")\n/.exec(ticker)![1]!) as string).replaceAll('$$', '$');
    const dir = mkdtempSync(join(tmpdir(), 'ticker-'));
    try {
      // PS-03 takes the connection and never answers.
      writeFileSync(join(dir, 'curl'), `#!/bin/sh\necho "$*" >> ${dir}/calls\ncase "$*" in *ps03*) exec sleep 20;; esac\n`, { mode: 0o755 });
      const child = spawn('sh', ['-c', script.replace('sleep 60', 'sleep 0.1')], { env: { PATH: `${dir}:${process.env.PATH}`, SERVICE_TOKEN: 't' }, stdio: 'ignore', detached: true });
      const ended = new Promise((done) => child.on('exit', done));
      const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n') : []);
      await vi.waitFor(() => expect(calls().filter((c) => c.includes('ps08')).length).toBeGreaterThan(2), 8_000);
      expect(calls().filter((c) => c.includes('ps03'))).toHaveLength(1);
      expect(calls()[0]).toMatch(/ -m \d+ /);
      child.kill('SIGTERM');
      expect(await ended).toBe(0);
      process.kill(-child.pid!, 'SIGKILL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ticks every tick-driven service and nothing else', () => {
    const plan = planStack(args('--modules', 'mod-13-offers', '--all-services'));
    expect(plan.tickTargets.map((s: any) => s.n)).toEqual(['PS-02', 'PS-03', 'PS-05', 'PS-08', 'PS-12']);
    const compose = renderCompose(plan, '..');
    for (const port of [4002, 4003, 4005, 4008, 4012]) expect(compose).toContain(`:${port}/api/tick`);
    for (const port of [4001, 4004, 4006, 4007, 4009, 4010, 4011]) expect(compose).not.toContain(`:${port}/api/tick`);
  });
});

describe('secrets', () => {
  const secretValues = (plan: any) =>
    Object.entries(plan.secrets as Record<string, string>)
      .map(([, value]) => value)
      .filter((v) => !v.startsWith('${'));

  it('generates 32 bytes of hex for every secret', () => {
    for (const value of secretValues(planStack(twoModules()))) expect(value).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never emits a known dev default', () => {
    const values = new Set(secretValues(planStack(args('--modules', 'mod-12-support-tickets', '--all-services'))));
    for (const bad of KNOWN_DEFAULTS) expect(values.has(bad)).toBe(false);
  });

  it('gives every secret in one stack a distinct value', () => {
    const values = secretValues(planStack(args('--modules', 'mod-04-invoice-billing,mod-12-support-tickets', '--all-services')));
    expect(new Set(values).size).toBe(values.length);
  });

  it('shares nothing between two customers', () => {
    const a = secretValues(planStack(twoModules()));
    const b = secretValues(planStack(twoModules()));
    expect(a).toHaveLength(b.length);
    expect(a.filter((value) => b.includes(value))).toEqual([]);
  });

  it('covers every secret the registry declares for the stack', () => {
    const plan = planStack(args('--modules', 'mod-12-support-tickets', '--all-services'));
    const secrets = plan.secrets as Record<string, string>;
    // Machine tokens are per caller; no service holds a shared SERVICE_TOKEN.
    expect(secrets.MOD12_PLATFORM_SERVICE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.STACK_TICKER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.PS05_INTEGRATION_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.PS04_AI_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.PS06_SIGNING_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.PS08_WEBHOOK_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.MOD12_INTAKE_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.MOD12_ADMIN_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(secrets).filter((k) => /^PS\d\d_SERVICE_TOKEN$/.test(k))).toEqual([]);
  });

  it('gives every caller its own machine token', () => {
    const secrets = planStack(args('--modules', 'mod-04-invoice-billing,mod-07-storefront,mod-13-offers')).secrets as Record<
      string,
      string
    >;
    const machine = Object.entries(secrets).filter(([name]) => name.endsWith('PLATFORM_SERVICE_TOKEN') || name.startsWith('STACK_'));
    expect(machine.map(([name]) => name)).toEqual(
      expect.arrayContaining(['MOD04_PLATFORM_SERVICE_TOKEN', 'MOD07_PLATFORM_SERVICE_TOKEN', 'MOD13_PLATFORM_SERVICE_TOKEN']),
    );
    expect(secrets.PLATFORM_SERVICE_TOKEN).toBeUndefined();
    const values = machine.map(([, value]) => value);
    expect(new Set(values).size).toBe(values.length);
  });

  it('names secrets by package: PS07_, MOD04_', () => {
    expect(envPrefix('ps-07-audit-log')).toBe('PS07_');
    expect(envPrefix('mod-04-invoice-billing')).toBe('MOD04_');
  });

  it('uses one fresh random value per call', () => {
    expect(newSecret()).not.toBe(newSecret());
    const plan = planStack(twoModules());
    const counted: string[] = [];
    generateSecrets(
      { modules: plan.modules.map((m: any) => m.mod), services: plan.services.map((s: any) => s.service) },
      () => {
        counted.push('x');
        return 'stub';
      },
    );
    expect(counted.length).toBeGreaterThan(5);
  });
});

describe('connector gateway', () => {
  it('gives PS-05 its public address and lets sign-ins return only to the module that drives connectors', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents,mod-12-support-tickets', '--all-services'));
    const env = plan.services.find((s: any) => s.service.id === 'ps-05-integration-hub')!.env;
    const agents = plan.modules.find((m: any) => m.mod.id === 'mod-18-ai-agents');
    expect(env.SELF_BASE_URL).toMatch(/^https:\/\/[^/]+\/integrations$/);
    expect(env.GATEWAY_RETURN_ORIGINS).toBe(agents.url);
    expect(env.SERVICE_CALLERS).toContain('mod-18-ai-agents:${MOD18_PLATFORM_SERVICE_TOKEN}:connectors');
  });
});

describe('agents started by an event', () => {
  it('wires PS-07 → PS-02 → MOD-18 inside the stack, each with only its own scope', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents,mod-12-support-tickets', '--all-services'));
    const env = (id: string) => plan.services.find((s: any) => s.service.id === id)!.env;
    const agents = plan.modules.find((m: any) => m.mod.id === 'mod-18-ai-agents');
    expect(env('ps-07-audit-log').WORKFLOW_URL).toBe('http://ps02:4002');
    expect(env('ps-07-audit-log').IDENTITY_URL).toBe('http://ps01:4001');
    expect(env('ps-02-workflow-engine').SERVICE_CALLERS).toContain('ps-07-audit-log:${PS07_PLATFORM_SERVICE_TOKEN}:events');
    expect(env('ps-02-workflow-engine').SERVICE_CALLERS).toContain('mod-18-ai-agents:${MOD18_PLATFORM_SERVICE_TOKEN}:subscribe');
    // Its own address as PS-02 reaches it, on a host PS-02's egress allows.
    expect(agents.env.WORKFLOW_URL).toBe('http://ps02:4002');
    expect(agents.env.WORKFLOW_CALLBACK_URL).toBe(`http://${agents.subdomain}:3018/hooks/ps-02`);
    expect(env('ps-02-workflow-engine').EGRESS_ALLOW_HOSTS.split(',')).toContain(agents.subdomain);
    expect(plan.modules.find((m: any) => m.mod.id === 'mod-12-support-tickets').env.WORKFLOW_CALLBACK_URL).toBeUndefined();
  });

  it('tells PS-02 who left, never ringing back into a service', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--all-services'));
    const env = (id: string) => plan.services.find((s: any) => s.service.id === id)!.env;
    expect(env('ps-01-identity').WORKFLOW_URL).toBe('http://ps02:4002');
    expect(env('ps-02-workflow-engine').SERVICE_CALLERS).toContain('ps-01-identity:${PS01_PLATFORM_SERVICE_TOKEN}:events');
    // MOD-18 hears it and has PS-05 forget the sign-ins: PS-02 reaches modules only.
    for (const service of plan.services) expect(env('ps-02-workflow-engine').EGRESS_ALLOW_HOSTS.split(',')).not.toContain(service.name);
  });

  it('forwards nothing from PS-07 in a stack without PS-02', () => {
    const plan = planStack(args('--modules', 'mod-12-support-tickets'));
    expect(plan.services.map((s: any) => s.service.id)).not.toContain('ps-02-workflow-engine');
    expect(plan.services.find((s: any) => s.service.id === 'ps-07-audit-log')!.env.WORKFLOW_URL).toBeUndefined();
  });
});

describe('service callers', () => {
  const callersOf = (plan: any, serviceId: string): string =>
    plan.services.find((s: any) => s.service.id === serviceId).env.SERVICE_CALLERS;

  it('gives MOD-01 no token PS-12 knows, even with PS-12 in the stack', () => {
    const plan = planStack(args('--modules', 'mod-01-customer-portal,mod-04-invoice-billing', '--all-services'));
    expect(callersOf(plan, 'ps-12-banking')).not.toContain('MOD01_');
    expect(callersOf(plan, 'ps-12-banking')).not.toContain('mod-01-customer-portal');
    // Its one credential is for the audit log, which it does write to.
    expect(callersOf(plan, 'ps-07-audit-log')).toContain('mod-01-customer-portal:${MOD01_PLATFORM_SERVICE_TOKEN}:events');
  });

  it('lets the shop pay but not bank: MOD-07 is on PS-08 without its ledger, absent from PS-12', () => {
    const plan = planStack(args('--modules', 'mod-07-storefront,mod-04-invoice-billing', '--all-services'));
    expect(callersOf(plan, 'ps-08-payments')).toContain('mod-07-storefront:${MOD07_PLATFORM_SERVICE_TOKEN}:intents,intents:confirm,refunds ');
    expect(callersOf(plan, 'ps-12-banking')).not.toContain('mod-07-storefront');
    expect(callersOf(plan, 'ps-12-banking')).toContain('mod-04-invoice-billing:${MOD04_PLATFORM_SERVICE_TOKEN}:orders,statements');
  });

  // The operator asks every module for a person's data; the hash is all a module holds of that token.
  const OPERATOR = 'operator:${STACK_OPERATOR_TOKEN_SHA256}:export';

  it('lets the operator, and no module, ask for a person’s data — in every module, and for nothing else', () => {
    const { modules } = JSON.parse(readFileSync(new URL('../../modules/registry.json', import.meta.url), 'utf8')) as { modules: { id: string }[] };
    const plan = planStack(args('--modules', modules.map((m) => m.id).join(',')));
    expect(plan.modules).toHaveLength(modules.length);
    for (const { mod, env } of plan.modules) {
      expect(env.PEER_CALLERS.split(' ').filter((c: string) => /(^operator:|\bexport\b)/.test(c)), mod.id).toEqual([OPERATOR]);
      expect(JSON.stringify(env), mod.id).not.toContain('STACK_OPERATOR_TOKEN}');
    }
    const value = (text: string, name: string) => [...text.matchAll(new RegExp(`^${name}=(.*)$`, 'gm'))].map((m) => m[1]!);
    const dotEnv = renderEnv(plan);
    const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
    expect(value(dotEnv, 'STACK_OPERATOR_TOKEN_SHA256')).toEqual([hashOf(value(dotEnv, 'STACK_OPERATOR_TOKEN')[0]!)]);
    // A token somebody replaced without its hash: the next run writes the one that fits, once.
    const rotated = renderEnv(carryOver(plan, dotEnv.replace(/^STACK_OPERATOR_TOKEN=.*$/m, 'STACK_OPERATOR_TOKEN=rotated')).plan);
    expect(value(rotated, 'STACK_OPERATOR_TOKEN_SHA256')).toEqual([hashOf('rotated')]);
  });

  it('hands each module its own token, and a peer token only when it calls a peer here', () => {
    const plan = planStack(args('--modules', 'mod-01-customer-portal,mod-04-invoice-billing,mod-13-offers'));
    const env = (id: string) => plan.modules.find((m: any) => m.mod.id === id).env;
    expect(env('mod-04-invoice-billing').PLATFORM_SERVICE_TOKEN).toBe('${MOD04_PLATFORM_SERVICE_TOKEN}');
    expect(env('mod-13-offers').PLATFORM_SERVICE_TOKEN).toBe('${MOD13_PLATFORM_SERVICE_TOKEN}');
    expect(env('mod-04-invoice-billing')).toMatchObject({ PEER_TOKEN: '${MOD04_PEER_TOKEN}', PEER_CALLERS: OPERATOR });
    // Asked, but asking nobody: the hash of its caller's token, and none of its own.
    expect(env('mod-13-offers').PEER_TOKEN).toBeUndefined();
    expect(env('mod-13-offers').PEER_CALLERS).toBe(`mod-04-invoice-billing:\${MOD04_PEER_TOKEN_SHA256}:transfer ${OPERATOR}`);
    expect(env('mod-01-customer-portal').PEER_TOKEN).toBeUndefined();
    expect(env('mod-01-customer-portal').PEER_CALLERS).toBe(OPERATOR);
  });

  it('lets the directory tell time tracking a last day, and only that', () => {
    const plan = planStack(args('--modules', 'mod-05-employee-directory,mod-11-time-tracking'));
    const env = (id: string) => plan.modules.find((m: any) => m.mod.id === id).env;
    expect(env('mod-05-employee-directory')).toMatchObject({ TIME_TRACKING_URL: 'http://time:3011', PEER_TOKEN: '${MOD05_PEER_TOKEN}' });
    expect(env('mod-11-time-tracking').PEER_CALLERS.split(' ').filter((c: string) => c.startsWith('mod-05-'))).toEqual(['mod-05-employee-directory:${MOD05_PEER_TOKEN_SHA256}:employment']);
    expect(planStack(args('--modules', 'mod-05-employee-directory')).modules[0].env.TIME_TRACKING_URL).toBeUndefined();
  });

  it('leaves a module that is broken into with nothing that opens another', () => {
    const plan = planStack(args('--modules', 'mod-07-storefront,mod-04-invoice-billing,mod-13-offers,mod-15-workspace,mod-18-ai-agents'));
    const env = (id: string) => plan.modules.find((m: any) => m.mod.id === id).env;
    // The public shop is asked by the shell and asks nobody.
    expect(env('mod-07-storefront').PEER_TOKEN).toBeUndefined();
    expect(env('mod-07-storefront').PEER_CALLERS).toBe(`mod-15-workspace:\${MOD15_PEER_TOKEN_SHA256}:read ${OPERATOR}`);
    expect(env('mod-04-invoice-billing').PEER_CALLERS).toBe(`mod-15-workspace:\${MOD15_PEER_TOKEN_SHA256}:read,session mod-18-ai-agents:\${MOD18_PEER_TOKEN_SHA256}:read ${OPERATOR}`);
    for (const m of plan.modules) {
      if (m.mod.id !== 'mod-15-workspace') expect(JSON.stringify(m.env)).not.toMatch(/MOD15_PEER_TOKEN\}/);
    }
    const dotEnv = renderEnv(plan);
    const value = (name: string) => dotEnv.match(new RegExp(`^${name}=(.*)$`, 'm'))![1]!;
    expect(value('MOD15_PEER_TOKEN_SHA256')).toBe(createHash('sha256').update(value('MOD15_PEER_TOKEN')).digest('hex'));
  });

  it('drives the ticker and alerting on tokens of their own', () => {
    const plan = planStack(twoModules());
    const compose = renderCompose(plan, '..');
    expect(compose).not.toContain('${PLATFORM_SERVICE_TOKEN}');
    expect(callersOf(plan, 'ps-03-notification-hub')).toContain('ops:${STACK_OPS_TOKEN}:ops');
    for (const s of plan.services.filter((p: any) => p.service.tickDriven)) {
      expect(s.env.SERVICE_CALLERS, s.service.id).toContain('ticker:${STACK_TICKER_TOKEN}:tick');
    }
  });

  it('lets only module-calling services reach back into the stack, and never another service', () => {
    const plan = planStack(args('--modules', 'mod-04-invoice-billing,mod-13-offers', '--all-services'));
    for (const s of plan.services) {
      const allow = s.env.EGRESS_ALLOW_HOSTS;
      if (!s.service.callsModules) {
        expect(allow, s.service.id).toBeUndefined();
        continue;
      }
      expect(allow.split(',').sort(), s.service.id).toEqual(plan.modules.map((m: any) => m.subdomain).sort());
      for (const host of ['ps01', 'ps12']) expect(allow.split(','), s.service.id).not.toContain(host);
    }
    expect(plan.services.filter((s: any) => s.env.EGRESS_ALLOW_HOSTS).map((s: any) => s.service.id)).toEqual([
      'ps-02-workflow-engine',
      'ps-03-notification-hub',
    ]);
  });
});

describe('mod-08 source database', () => {
  const both = 'mod-08-reporting-suite,mod-04-invoice-billing';

  it('provisions mod-08 alone, against its own source database', () => {
    // The registry says mod-08 ACCEPTS a source database, not that it needs
    // one: server/config.ts defaults SOURCE_DB_PATH to ./source.db and the
    // module generates a demo source at boot. A single-module stack is valid.
    const plan = planStack(args('--modules', 'mod-08-reporting-suite'));
    const reporting = plan.modules.find((m: any) => m.mod.id === 'mod-08-reporting-suite')!;
    expect(plan.modules).toHaveLength(1);
    expect(reporting.env.SOURCE_DB_PATH).toBeUndefined();
    expect(reporting.sourceOf).toBeNull();
    expect(reporting.sourceVolume).toBeNull();

    const compose = renderCompose(plan, '..');
    expect(compose).toContain('reporting:');
    expect(compose).not.toContain('/source:ro');
    expect(compose).not.toContain('SOURCE_DB_PATH');
    expect(JSON.parse(renderManifest(plan)).modules[0].sourceDb).toBeNull();
  });

  it('leaves the source database out of a multi-module stack when not asked for', () => {
    const plan = planStack(args('--modules', both));
    const reporting = plan.modules.find((m: any) => m.mod.id === 'mod-08-reporting-suite')!;
    expect(reporting.env.SOURCE_DB_PATH).toBeUndefined();
    expect(renderCompose(plan, '..')).not.toContain('/source:ro');
  });

  it('refuses a source module that is not in the selection', () => {
    expect(() => planStack(args('--modules', both, '--source-db', 'mod-10-crm-lite'))).toThrow(
      /not in --modules/,
    );
  });

  it('refuses mod-08 as its own source', () => {
    expect(() => planStack(args('--modules', both, '--source-db', 'mod-08-reporting-suite'))).toThrow(
      /reports on a source database itself/,
    );
  });

  it('refuses --source-db when nothing accepts one', () => {
    expect(() => planStack(args('--modules', 'mod-13-offers', '--source-db', 'mod-13-offers'))).toThrow(
      /no selected module accepts a source database/,
    );
  });

  it('mounts the source volume read-only and waits for its owner to be healthy', () => {
    const plan = planStack(args('--modules', both, '--source-db', 'mod-04-invoice-billing'));
    const reporting = plan.modules.find((m: any) => m.mod.id === 'mod-08-reporting-suite')!;
    expect(reporting.env.SOURCE_DB_PATH).toBe('/source/data.db');
    expect(reporting.sourceVolume).toBe('invoicing-data');

    const compose = renderCompose(plan, '..');
    expect(compose).toContain('"invoicing-data:/source:ro"');
    expect(compose).toMatch(/invoicing:\n {8}condition: "service_healthy"/);
  });

  it('restricts the consumer to report_* views when the source publishes a contract', () => {
    // MOD-04 declares publishesReportViews, so pointing MOD-08 at it must
    // enable the contract by itself — leaving that to a hand edit of .env
    // means the default deployment reads MOD-04's private tables.
    const plan = planStack(args('--modules', both, '--source-db', 'mod-04-invoice-billing'));
    const reporting = plan.modules.find((m: any) => m.mod.id === 'mod-08-reporting-suite')!;
    expect(reporting.env.SOURCE_DB_PATH).toBe('/source/data.db');
    // config.ts parses SOURCE_VIEWS_ONLY === 'true', so the exact string matters.
    expect(reporting.env.SOURCE_VIEWS_ONLY).toBe('true');
    expect(reporting.sourceViewsOnly).toBe(true);

    const compose = renderCompose(plan, '..');
    expect(compose).toContain('SOURCE_DB_PATH: "/source/data.db"');
    expect(compose).toContain('SOURCE_VIEWS_ONLY: "true"');

    const manifest = JSON.parse(renderManifest(plan));
    const entry = manifest.modules.find((m: any) => m.id === 'mod-08-reporting-suite');
    expect(entry).toMatchObject({ sourceDb: 'mod-04-invoice-billing', sourceViewsOnly: true });
  });

  it('leaves the consumer unrestricted when the source publishes no views', () => {
    // MOD-03 has no report_* contract. Implying one would restrict MOD-08 to
    // a surface that does not exist, so this stays exactly as it was.
    const plan = planStack(
      args(
        '--modules',
        'mod-03-inventory-management,mod-08-reporting-suite',
        '--source-db',
        'mod-03-inventory-management',
      ),
    );
    const reporting = plan.modules.find((m: any) => m.mod.id === 'mod-08-reporting-suite')!;
    expect(reporting.env.SOURCE_DB_PATH).toBe('/source/data.db');
    expect(reporting.env.SOURCE_VIEWS_ONLY).toBeUndefined();
    expect(reporting.sourceViewsOnly).toBe(false);
    expect(renderCompose(plan, '..')).not.toContain('SOURCE_VIEWS_ONLY');
  });

  it('sets no SOURCE_VIEWS_ONLY at all when there is no --source-db', () => {
    const plan = planStack(args('--modules', 'mod-08-reporting-suite'));
    const reporting = plan.modules[0]!;
    expect(reporting.env.SOURCE_VIEWS_ONLY).toBeUndefined();
    expect(reporting.sourceViewsOnly).toBe(false);
    expect(renderCompose(plan, '..')).not.toContain('SOURCE_VIEWS_ONLY');
  });

  it('drives restricted mode off the registry, naming no module in the generator', () => {
    // The pairing must follow the declared constraint, not a hard-coded id:
    // a second module that publishes a contract has to work with no change
    // to deploy/provision.mjs.
    const generator = readFileSync(
      fileURLToPath(new URL('../provision.mjs', import.meta.url)),
      'utf8',
    );
    // Comments stripped: the usage example in the file header cites real
    // module ids on purpose, and documentation cannot branch on anything.
    const code = generator.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const mentioned = [...code.matchAll(/\bmod-\d{2}-[a-z-]+\b/g)].map((m) => m[0]);
    expect(mentioned, 'provision.mjs logic must not name a module id').toEqual([]);
    expect(code).toContain('publishesReportViews');
  });
});

describe('rendered artifacts', () => {
  const plan = planStack(twoModules());
  const files = renderAll(plan, '../..');

  it('references no environment variable that .env does not define', () => {
    // The one invariant that makes a generated stack actually start.
    const defined = new Set(
      files['.env']
        .split('\n')
        .filter((line) => /^[A-Z]/.test(line))
        .map((line) => line.split('=')[0]),
    );
    for (const artifact of ['docker-compose.yml', 'Caddyfile'] as const) {
      const referenced = [...files[artifact].matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/g)].map((m) => m[1]);
      const undefinedVars = [...new Set(referenced)].filter((name) => !defined.has(name)).sort();
      // $$url / $$SERVICE_TOKEN in the ticker command and $$STACK_TOKEN in
      // Alertmanager's are shell vars escaped for Compose, not interpolations.
      expect(undefinedVars.filter((n) => !['url', 'SERVICE_TOKEN', 'STACK_TOKEN'].includes(n)), artifact).toEqual([]);
    }
  });

  it('builds services and modules from their own Dockerfiles', () => {
    expect(files['docker-compose.yml']).toContain('dockerfile: "deploy/Dockerfile"');
    expect(files['docker-compose.yml']).toContain('dockerfile: "deploy/module.Dockerfile"');
    expect(files['docker-compose.yml']).not.toContain('deploy/demo/');
  });

  it('runs everything in production mode on its own named volume', () => {
    const compose = files['docker-compose.yml'];
    expect(compose.match(/NODE_ENV: "production"/g)).toHaveLength(plan.services.length + plan.modules.length);
    for (const volume of ['ps01-data', 'ps10-data', 'invoicing-data', 'offers-data']) {
      expect(compose).toContain(`${volume}:/data`);
    }
  });

  /** One container's block of the compose file. */
  const blockOf = (compose: string, name: string) => new RegExp(`^  ${name}:\n((?: {4}.*\n)+)`, 'm').exec(compose)![1]!;

  it('fences in every service and module: not root, nothing writable but the volume, bounded memory', () => {
    const compose = files['docker-compose.yml'];
    for (const name of [...plan.services.map((s: any) => s.name), ...plan.modules.map((m: any) => m.subdomain)]) {
      const block = blockOf(compose, name);
      expect(block, name).toContain('read_only: true');
      expect(block, name).toContain('mem_limit: "1g"');
      expect(block, name).toMatch(/cap_drop:\n\s+- "ALL"\n/);
      // What run-as-node.mjs needs to hand the volume over and change the user; nothing more.
      expect(block.match(/cap_add:\n((?:\s+- .*\n)+)/)![1]!.match(/"\w+"/g), name).toEqual(['"CHOWN"', '"SETUID"', '"SETGID"']);
    }
  });

  it('bounds the log of every container, and lets none gain rights', () => {
    const everything = renderCompose(planStack(args('--modules', 'mod-18-ai-agents,mod-04-invoice-billing', '--all-services', '--local-model', 'qwen3.5-4b')), '..');
    const names = [...everything.slice(everything.indexOf('services:'), everything.indexOf('\nnetworks:')).matchAll(/^  ([\w-]+):$/gm)].map((m) => m[1]!);
    expect(names).toEqual(expect.arrayContaining(['caddy', 'ticker', 'prometheus', 'node-exporter', 'ps14-engine', 'ps13']));
    for (const name of names) {
      const block = blockOf(everything, name);
      expect(block, name).toMatch(/logging:\n\s+driver: "json-file"\n\s+options:\n\s+max-size: "10m"\n\s+max-file: "5"/);
      expect(block, name).toContain('no-new-privileges:true');
      expect(block, name).toMatch(/mem_limit: "/);
      expect(block, name).toMatch(/cap_drop:\n\s+- "ALL"/);
    }
    // Chromium cannot open its own sandbox in there.
    expect(blockOf(everything, 'ps13')).toContain('BROWSER_SANDBOX: "container"');
  });

  it('health-checks every service and module on /api/ready', () => {
    for (const { service } of plan.services) {
      expect(files['docker-compose.yml']).toContain(`http://localhost:${service.defaultPort}/api/ready`);
    }
    for (const { mod } of plan.modules) {
      expect(files['docker-compose.yml']).toContain(`http://localhost:${mod.defaultPort}/api/ready`);
    }
    expect(files['docker-compose.yml']).not.toContain('/api/health');
  });

  it('gives each module a subdomain and each service its subpath in the Caddyfile', () => {
    const caddy = files.Caddyfile;
    expect(caddy).toContain('invoicing.{$PLATFORM_DOMAIN} {');
    expect(caddy).toContain('reverse_proxy invoicing:3004');
    expect(caddy).toContain('offers.{$PLATFORM_DOMAIN} {');
    expect(caddy).toContain('handle_path /identity/* {');
    expect(caddy).toContain('reverse_proxy ps01:4001');
    // A service that is not in the stack gets no route.
    expect(caddy).not.toContain('/workflow/*');
    expect(caddy).toContain('email {$ACME_EMAIL}');
  });

  it('keeps metrics and ticks inside, and compresses what the modules answer', () => {
    const caddy = files.Caddyfile;
    const services = caddy.slice(caddy.indexOf('\n{$PLATFORM_DOMAIN} {'));
    expect(services.match(/respond @inside 404/g)).toHaveLength(plan.services.length);
    expect(caddy.match(/@inside path \/api\/metrics \/api\/metrics\/\* \/api\/tick \/api\/tick\/\*/g)).toHaveLength(plan.services.length);
    expect(caddy.match(/\tencode zstd gzip/g)).toHaveLength(plan.modules.length);
    // Not the sign-in pages (BREACH), and nothing is closed to anybody unasked.
    expect(services).not.toContain('encode');
    expect(caddy).not.toContain('remote_ip');
  });

  it('--admin-from closes the services’ own addresses, and leaves sign-in and callbacks open', () => {
    const closed = planStack(args('--modules', 'mod-13-offers', '--all-services', '--admin-from', '10.1.0.0/16,2001:db8::/32'));
    const block = (prefix: string) => new RegExp(`handle_path ${prefix}/\\* \\{[\\s\\S]*?\\n\\t\\}`).exec(renderCaddyfile(closed))![0];
    expect(block('/audit')).toContain('not remote_ip 10.1.0.0/16 2001:db8::/32');
    expect(block('/audit')).not.toContain('not path');
    expect(block('/identity')).not.toContain('remote_ip');
    expect(block('/payments')).toContain('not path /api/webhooks/*');
    expect(block('/integrations')).toContain('not path /oauth/* /api/webhooks/*');
    // A re-provision that does not repeat it must not open them again.
    const manifest = JSON.parse(renderManifest(closed));
    expect(flagsOf(manifest)).toContainEqual(['--admin-from', '10.1.0.0/16,2001:db8::/32']);
    for (const bad of ['10.1.0.0/33', '10.1.0', '0.0.0.0/0', 'private_ranges', '10.0.0.1 }', '']) expect(() => args('--modules', 'mod-13-offers', '--admin-from', bad), bad).toThrow(/--admin-from/);
  });

  it('lists the values only the customer can supply, once each', () => {
    expect(plan.placeholders).toEqual([
      'ACME_EMAIL',
      'SELLER_NAME',
      'SELLER_ADDRESS',
      'SELLER_VAT_ID',
      'SELLER_EMAIL',
    ]);
    for (const name of plan.placeholders) {
      expect(files['.env'].match(new RegExp(`^${name}=`, 'gm')), name).toHaveLength(1);
      expect(files['README.md']).toContain(`\`${name}\``);
    }
    // The seller identity is one fact about the customer, so it is one value
    // in .env even though two modules read it.
    expect(files['docker-compose.yml'].match(/SELLER_NAME: "\$\{SELLER_NAME\}"/g)).toHaveLength(2);
  });

  it('records the resolved selection in the manifest', () => {
    const manifest = JSON.parse(files['manifest.json']);
    expect(manifest.registrySchemaVersion).toBe(1);
    expect(manifest.customer).toBe('blaustern');
    expect(manifest.domain).toBe('blaustern.example.com');
    expect(manifest.identityOrg).toBe('blaustern');
    expect(manifest.ticker).toBe(true);
    expect(manifest.modules.map((m: any) => m.id)).toEqual(['mod-04-invoice-billing', 'mod-13-offers']);
    expect(manifest.modules[1]).toMatchObject({
      subdomain: 'offers',
      url: 'https://offers.blaustern.example.com',
      port: 3013,
      supportsSso: true,
      sourceDb: null,
    });
    expect(manifest.services).toHaveLength(11);
    expect(manifest.services[0]).toMatchObject({ id: 'ps-01-identity', internalUrl: 'http://ps01:4001' });
    expect(manifest.placeholders).toEqual(plan.placeholders);
    expect(Date.parse(manifest.generatedAt)).not.toBeNaN();
  });

  it('names the Compose project after the customer', () => {
    expect(files['docker-compose.yml']).toContain('name: "0815-blaustern"');
  });

  it('marks the generated files as generated', () => {
    for (const name of ['docker-compose.yml', '.env', 'Caddyfile', 'README.md'] as const) {
      expect(files[name], name).toContain('GENERATED by');
    }
  });

  it('renders deterministically for a fixed plan', () => {
    expect(renderCompose(plan, '../..')).toBe(files['docker-compose.yml']);
    expect(renderEnv(plan)).toBe(files['.env']);
    expect(renderCaddyfile(plan)).toBe(files.Caddyfile);
    expect(renderManifest(plan)).toBe(files['manifest.json']);
  });
});

describe('build context', () => {
  // Everything here is derived from where this file actually is, never from what
  // the checkout is called: these have to hold after `git clone <url> anything`,
  // in a fork under a different name, and on a CI runner's own path.
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

  it('is relative while the stack lives inside the repository', () => {
    // <repo>/customers/demo -> two levels up is the repository root.
    expect(buildContextFor(join(repoRoot, 'customers', 'demo'))).toBe('../..');
    expect(buildContextFor(join(repoRoot, 'a', 'b', 'c'))).toBe('../../..');
    // The root itself is the context "." rather than an empty string.
    expect(buildContextFor(repoRoot)).toBe('.');
  });

  it('is the absolute repository root when the stack lives outside it', () => {
    // A sibling of the repository root is outside it wherever the repo lives.
    const outside = buildContextFor(resolve(repoRoot, '..', 'stack-outside-the-repo'));
    expect(isAbsolute(outside)).toBe(true);
    expect(outside).toBe(repoRoot);
    // No trailing slash: it goes straight into `build.context` in the compose file.
    expect(outside.endsWith('/')).toBe(false);
  });

  it('resolves a relative --out against the working directory, not the repo', () => {
    // provision.mjs is run from anywhere; a relative --out must mean what the
    // shell meant by it. Compare against cwd rather than hardcoding a path.
    expect(buildContextFor('customers/demo')).toBe(buildContextFor(resolve(process.cwd(), 'customers/demo')));
  });
});

describe('writeStack', () => {
  it('writes the stack and its monitoring config', () => {
    const dir = scratch();
    const written = writeStack(planStack(twoModules()), dir);
    expect(written.files.sort()).toEqual([
      '.env',
      'Caddyfile',
      'README.md',
      'VERFAHRENSDOKUMENTATION.md',
      'backup.env',
      'docker-compose.yml',
      'manifest.json',
      'monitoring/alertmanager.yml',
      'monitoring/alerts.yml',
      'monitoring/blackbox.yml',
      'monitoring/prometheus.yml',
    ]);
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toContain('mod-13-offers');
    // The nested directory has to be created, not assumed.
    expect(readFileSync(join(dir, 'monitoring', 'prometheus.yml'), 'utf8')).toContain('job_name: platform-services');
  });

  it('names every retention setting in German for the tax audit', () => {
    const all = Object.fromEntries(Object.entries(renderAll(planStack({ ...twoModules(), allServices: true }), '../..')));
    for (const r of RETENTION_SETTINGS) expect(all['VERFAHRENSDOKUMENTATION.md'], r.name).toContain(`\`${r.name}\``);
    expect(all['VERFAHRENSDOKUMENTATION.md']).not.toContain('undefined');
  });

  it('describes this stack, not the catalogue, for a tax audit', () => {
    const doc = renderAll(planStack(twoModules()), '../..')['VERFAHRENSDOKUMENTATION.md'];
    expect(doc).toContain('MOD-04');
    expect(doc).toContain('MOD-13');
    expect(doc).not.toContain('MOD-11');
    expect(doc).toContain('`MESSAGE_RETENTION_DAYS`');
    expect(doc).not.toMatch(/undefined|\[object/);
    // No secret of the stack belongs into a file handed to the tax office.
    const secrets = Object.values(planStack(twoModules()).secrets) as string[];
    expect(secrets.length).toBeGreaterThan(0);
    for (const secret of secrets) expect(doc).not.toContain(secret);
  });

  it('creates the output directory private to the operator', () => {
    const dir = join(scratch(), 'customer');
    writeStack(planStack(twoModules()), dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });

  it('writes backup.env with a fresh passphrase, readable by the operator only — and never overwrites it', () => {
    const dir = scratch();
    writeStack(planStack(twoModules()), dir);
    const first = readFileSync(join(dir, 'backup.env'), 'utf8');
    const passphrase = /^BACKUP_PASSPHRASE=(.+)$/m.exec(first)?.[1] ?? '';
    expect(passphrase).toMatch(/^[0-9a-f]{48}$/);
    expect(first).toMatch(/^BACKUP_TARGETS=$/m); // no target yet: the nightly run fails loudly until one is set
    for (const secret of ['backup.env', '.env']) {
      expect(statSync(join(dir, secret)).mode & 0o077, secret).toBe(0);
    }
    expect(writeStack(planStack(twoModules()), scratch()).files).toContain('backup.env');

    // A re-provision must keep it: that passphrase opens every archive already on the NAS.
    writeFileSync(join(dir, 'backup.env'), first.replace('BACKUP_TARGETS=', 'BACKUP_TARGETS=/mnt/nas'));
    const again = writeStack(planStack(twoModules()), dir, { force: true });
    expect(again.files).not.toContain('backup.env');
    expect(readFileSync(join(dir, 'backup.env'), 'utf8')).toContain('BACKUP_TARGETS=/mnt/nas');
    expect(readFileSync(join(dir, 'backup.env'), 'utf8')).toContain(`BACKUP_PASSPHRASE=${passphrase}`);
  });

  it('creates the directory when it does not exist', () => {
    const dir = join(scratch(), 'nested', 'deeper');
    expect(writeStack(planStack(twoModules()), dir).dir).toBe(dir);
  });

  it('refuses to clobber a non-empty directory', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'something-precious.txt'), 'keep me');
    expect(() => writeStack(planStack(twoModules()), dir)).toThrow(/is not empty — pass --force/);
    expect(readFileSync(join(dir, 'something-precious.txt'), 'utf8')).toBe('keep me');
  });

  it('overwrites with --force', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'docker-compose.yml'), 'stale');
    writeStack(planStack(twoModules()), dir, { force: true });
    expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toContain('GENERATED by');
  });

  it('does not treat an empty existing directory as a clobber', () => {
    const dir = scratch();
    expect(() => writeStack(planStack(twoModules()), dir)).not.toThrow();
  });
});

describe('PLACEHOLDER value', () => {
  it('is obvious enough that nobody ships it by accident', () => {
    expect(PLACEHOLDER).toBe('FILL-ME-IN');
  });
});

describe('AI on the server (PS-14, --local-model)', () => {
  const idsOf = (plan: any) => plan.services.map((s: any) => s.service.id);
  const svc = (plan: any, id: string) => plan.services.find((s: any) => s.service.id === id);

  it('is never in a stack nobody asked it for, --all-services included', () => {
    // A 4–7 GB download and as much memory: "every service" must not mean that.
    expect(idsOf(planStack(args('--modules', 'mod-18-ai-agents', '--all-services')))).not.toContain('ps-14-local-models');
    expect(renderCompose(planStack(args('--modules', 'mod-18-ai-agents', '--all-services')), '..')).not.toContain('ps14-engine');
  });

  it('wires PS-04 to PS-14 and PS-14 to its engine, and gives PS-04 the time a cold model takes', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--local-model', 'qwen3.5-4b'));
    const ps04 = svc(plan, 'ps-04-ai-platform');
    const ps14 = svc(plan, 'ps-14-local-models');
    expect(ps04.env.LOCAL_MODELS_URL).toBe('http://ps14:4014');
    expect(ps04.env.PROVIDER_TIMEOUT_SECONDS).toBe('600');
    expect(ps14.env.SERVICE_CALLERS).toBe('ps-04-ai-platform:${PS04_PLATFORM_SERVICE_TOKEN}:chat');
    expect(ps04.env.PLATFORM_SERVICE_TOKEN).toBe('${PS04_PLATFORM_SERVICE_TOKEN}');
    expect(ps14.env).toMatchObject({
      ENGINE_URL: 'http://ps14-engine:11434',
      LOCAL_MODEL: 'qwen3.5-4b',
      LOCAL_MODELS_MEMORY_MB: '5324',
      LOCAL_MODELS_GPU: 'false',
      LOCAL_MODELS_AUTO_INSTALL: 'true',
    });
    // No module reaches PS-14 itself: PS-04 is its only caller.
    for (const m of plan.modules) expect(m.env.LOCAL_MODELS_URL).toBeUndefined();
    // …and a module that bounds its wait on PS-04 waits longer than PS-04 waits on the model.
    expect(plan.modules.find((m: any) => m.mod.id === 'mod-18-ai-agents').env.AI_TIMEOUT_SECONDS).toBe('660');
    expect(planStack(args('--modules', 'mod-18-ai-agents')).modules[0].env.AI_TIMEOUT_SECONDS).toBeUndefined();
  });

  it('reads invoices through PS-15, which brings PS-04 along — and each hop outwaits the next one on a cold model', () => {
    // MOD-04 alone: PS-15 is its reader, PS-04 is there because PS-15 uses it.
    const plain = planStack(args('--modules', 'mod-04-invoice-billing'));
    expect(idsOf(plain)).toEqual(expect.arrayContaining(['ps-04-ai-platform', 'ps-15-document-reading']));
    const mod04 = plain.modules[0];
    expect(mod04.env.READING_URL).toBe('http://ps15:4015');
    // The module never calls PS-04 itself any more, and holds no grant there.
    expect(mod04.env.AI_URL).toBeUndefined();
    expect(svc(plain, 'ps-04-ai-platform').env.SERVICE_CALLERS).not.toContain('mod-04-invoice-billing');
    const ps15 = svc(plain, 'ps-15-document-reading');
    expect(ps15.env.SERVICE_CALLERS).toBe('mod-04-invoice-billing:${MOD04_PLATFORM_SERVICE_TOKEN}:read');
    expect(ps15.env.AI_URL).toBe('http://ps04:4004');
    expect(ps15.env.PLATFORM_SERVICE_TOKEN).toBe('${PS15_PLATFORM_SERVICE_TOKEN}');
    expect(svc(plain, 'ps-04-ai-platform').env.SERVICE_CALLERS).toContain('ps-15-document-reading:${PS15_PLATFORM_SERVICE_TOKEN}:extract');
    expect(ps15.env.AI_TIMEOUT_SECONDS).toBeUndefined();
    expect(mod04.env.READING_TIMEOUT_SECONDS).toBeUndefined();

    // With a model on the server: PS-14 600 s < PS-04 → PS-15 660 s < MOD-04 → PS-15 720 s.
    const local = planStack(args('--modules', 'mod-04-invoice-billing', '--local-model', 'qwen3.5-4b'));
    expect(svc(local, 'ps-04-ai-platform').env.PROVIDER_TIMEOUT_SECONDS).toBe('600');
    expect(svc(local, 'ps-15-document-reading').env.AI_TIMEOUT_SECONDS).toBe('660');
    expect(local.modules[0].env.READING_TIMEOUT_SECONDS).toBe('720');
  });

  it('fences the engine in: its own network, a memory ceiling PS-14 knows, no port, one model at a time', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--local-model', 'gemma4-e4b'));
    const compose = renderCompose(plan, '..');
    const engine = /\n  ps14-engine:\n((?:    .*\n|\s*\n)*)/.exec(compose)![1]!;
    expect(compose).toContain('image: "ollama/ollama:');
    expect(compose).toMatch(/ps14-engine:[\s\S]*?mem_limit: "8524m"/);
    expect(svc(plan, 'ps-14-local-models').env.LOCAL_MODELS_MEMORY_MB).toBe('8524');
    expect(compose).toMatch(/OLLAMA_MAX_LOADED_MODELS: "1"/);
    expect(compose).toMatch(/ps14-engine:[\s\S]*?networks:\n\s+- "local-ai"\n/);
    expect(compose).toMatch(/ps14:[\s\S]*?networks:\n\s+- "platform"\n\s+- "local-ai"/);
    expect(compose).toContain('ps14-engine-models:');
    expect(engine).not.toMatch(/ports:/);
    expect(compose).not.toContain('nvidia');
    // Only PS-14 shares the engine's network.
    expect(compose.match(/- "local-ai"/g)).toHaveLength(2);
  });

  it('hands the engine the GPU only when asked', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--local-model', 'qwen3.5-9b', '--local-model-gpu'));
    expect(renderCompose(plan, '..')).toMatch(/driver: "nvidia"/);
    expect(svc(plan, 'ps-14-local-models').env.LOCAL_MODELS_GPU).toBe('true');
  });

  it('refuses what cannot work, by name', () => {
    expect(() => args('--modules', 'mod-18-ai-agents', '--local-model', 'llama3')).toThrow(/not in PS-14's catalogue/);
    expect(() => args('--modules', 'mod-18-ai-agents', '--local-model-gpu')).toThrow(/needs --local-model/);
    expect(() => planStack(args('--modules', 'mod-13-offers', '--local-model', 'qwen3.5-4b'))).toThrow(/needs PS-04/);
  });

  it('says what it set up, in the manifest and the README', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--local-model', 'qwen3.5-4b'));
    expect(JSON.parse(renderManifest(plan)).localModel).toEqual({ id: 'qwen3.5-4b', gpu: false, memoryMb: 5324 });
    expect(renderReadme(plan)).toContain('**AI on this server.**');
    expect(renderReadme(planStack(args('--modules', 'mod-18-ai-agents')))).not.toContain('AI on this server');
  });
});

describe('the visible browser (PS-13)', () => {
  it('lets PS-05 open sessions there, with the scope the registry grants, and fences it in', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--all-services'));
    const svc = (id: string) => plan.services.find((s: any) => s.service.id === id)!;
    expect(svc('ps-05-integration-hub').env.BROWSER_URL).toBe('http://ps13:4013');
    expect(svc('ps-13-browser').env.SERVICE_CALLERS).toContain('ps-05-integration-hub:${PS05_PLATFORM_SERVICE_TOKEN}:sessions');
    expect(svc('ps-13-browser').env.SERVICE_CALLERS).toContain('mod-18-ai-agents:${MOD18_PLATFORM_SERVICE_TOKEN}:watch');
    expect(plan.modules.find((m: any) => m.mod.id === 'mod-18-ai-agents').env.BROWSER_URL).toBe('http://ps13:4013');
    const compose = renderCompose(plan, '..');
    expect(svc('ps-13-browser').env.BROWSER_MAX_SESSIONS).toBe('2');
    expect(compose).toMatch(/mem_limit: "2048m"/);
    expect(compose).toMatch(/shm_size: "1gb"/);
    expect(compose).toMatch(/cap_drop:\n\s+- "ALL"/);
  });

  it('keeps the browser off the network the other services are on', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents,mod-04-invoice-billing', '--all-services'));
    const compose = renderCompose(plan, '..');
    const networksOf = (name: string) => {
      const block = new RegExp(`\\n  ${name}:\\n((?:    .*\\n|\\s*\\n)*)`).exec(compose)![1]!;
      return [...(/\n    networks:\n((?:      - .*\n)*)/.exec(`\n${block}`)?.[1] ?? '').matchAll(/- "(.*)"/g)].map((m) => m[1]);
    };
    expect(networksOf('ps13')).toEqual(['browser']);
    const agents = plan.modules.find((m: any) => m.mod.id === 'mod-18-ai-agents')!.subdomain;
    const others = plan.modules.find((m: any) => m.mod.id === 'mod-04-invoice-billing')!.subdomain;
    // Those who drive it, sign its admin in, front it and measure it — both networks.
    for (const name of ['ps05', 'ps01', agents, 'caddy', 'prometheus']) expect([name, networksOf(name)]).toEqual([name, ['platform', 'browser']]);
    for (const name of ['ps06', 'ps11', others]) expect([name, networksOf(name)]).toEqual([name, ['platform']]);
    expect(compose).toMatch(/\n  browser: \{\}/);
    expect(renderCompose(planStack(args('--modules', 'mod-04-invoice-billing')), '..')).not.toMatch(/\n  browser:/);
  });

  it('grows the memory ceiling with the browsers it may run, so Chromium is not killed mid-run', () => {
    const plan = planStack(args('--modules', 'mod-18-ai-agents', '--all-services', '--browsers', '10'));
    expect(plan.services.find((s: any) => s.service.id === 'ps-13-browser')!.env.BROWSER_MAX_SESSIONS).toBe('10');
    expect(renderCompose(plan, '..')).toMatch(/mem_limit: "4512m"/);
    expect(browserMemoryMb(1)).toBe(2048);
    expect(() => args('--modules', 'mod-18-ai-agents', '--browsers', '0')).toThrow(/1 to 20/);
    expect(() => args('--modules', 'mod-18-ai-agents', '--browsers', '21')).toThrow(/1 to 20/);
    expect(() => args('--modules', 'mod-18-ai-agents', '--browsers', '2.5')).toThrow(/1 to 20/);
  });

  it('gives PS-05 no browser in a stack without PS-13', () => {
    const plan = planStack(args('--modules', 'mod-12-support-tickets'));
    expect(plan.services.find((s: any) => s.service.id === 'ps-05-integration-hub')?.env.BROWSER_URL).toBeUndefined();
  });
});
