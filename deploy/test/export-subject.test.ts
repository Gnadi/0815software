/**
 * The subject-access fan-out.
 *
 * The property that matters is not that it collects — it is that it never
 * hides what it did not collect. An assembled report that looks complete while
 * a module's records were never touched is worse than no tool: the controller
 * signs off on an answer that is wrong. So these check the gaps as carefully
 * as the sources.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collect, main } from '../export-subject.mjs';
import { planStack, renderManifest, SUBJECT_EXPORTERS } from '../provision.mjs';

const registry = JSON.parse(readFileSync(new URL('../../modules/registry.json', import.meta.url), 'utf8')) as { services: { id: string; n: string }[]; modules: { id: string; n: string }[] };

const manifest = JSON.parse(
  renderManifest(
    planStack({
      customer: 'demo',
      org: 'demo',
      domain: 'demo.example.com',
      moduleIds: ['mod-04-invoice-billing', 'mod-13-offers'],
      allServices: true,
    }),
  ),
);

/** What a module says (server/subject-export.ts), with the files it can hand out. */
interface FakeModule {
  answer: Record<string, unknown>;
  files?: Record<string, Buffer>;
}
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const module = (id: string, more: Record<string, unknown> = {}, files?: Record<string, Buffer>): FakeModule => ({
  answer: { module: id, subject: 'ada@acme.test', holds: 'x', sections: [], check_by_hand: [], left_out: [], files: Object.entries(files ?? {}).map(([fileId, bytes]) => ({ id: fileId, name: `${fileId.split('/')[1]}.pdf`, sha256: sha256(bytes) })), ...more },
  files,
});
const MODULES: Record<string, FakeModule> = { ':3004/': module('mod-04-invoice-billing'), ':3013/': module('mod-13-offers') };

/** A fetch double that answers for the services that can export, and for the modules on their ports. */
function fakeFetch(answers: Record<string, unknown>, failing: string[] = [], modules = MODULES) {
  const asked: string[] = [];
  const impl = async (url: string) => {
    asked.push(url);
    const mod = Object.entries(modules).find(([port]) => url.includes(port))?.[1];
    if (mod && !failing.some((f) => url.includes(f))) {
      const file = new URL(url).searchParams.get('file');
      const bytes = file === null ? null : mod.files![file]!;
      return { ok: true, status: 200, json: async () => structuredClone(mod.answer), arrayBuffer: async () => new Uint8Array(bytes!).buffer };
    }
    const service = Object.keys(answers).find((prefix) => url.includes(prefix));
    if (failing.some((f) => url.includes(f))) return { ok: false, status: 503, json: async () => ({}) };
    if (!service) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answers[service] };
  };
  return { impl, asked };
}

const ANSWERS = {
  '/identity': { service: 'ps-01-identity', records: { user: [{ email: 'ada@acme.test' }] } },
  '/notify': { service: 'ps-03-notification-hub', records: { messages: [{ id: 1 }] } },
  '/audit': { service: 'ps-07-audit-log', records: {} },
  '/workflow': { service: 'ps-02-workflow-engine', records: {} },
  '/ai': { service: 'ps-04-ai-platform', records: {} },
  '/integrations': { service: 'ps-05-integration-hub', records: {} },
  '/banking': { service: 'ps-12-banking', records: {} },
  '/browser': { service: 'ps-13-browser', records: {} },
  '/customers': { service: 'ps-11-customers', records: { parties: [{ id: 4 }] } },
};

describe('what the export knows of the registry', () => {
  const source = readFileSync(new URL('../export-subject.mjs', import.meta.url), 'utf8');
  const services = registry.services.map((s) => s.id);
  const listed = (name: string) => [...source.slice(source.indexOf(`const ${name} = {`), source.indexOf('};', source.indexOf(`const ${name} = {`))).matchAll(/^ {2}'(ps-[a-z0-9-]+)':/gm)].map((m) => m[1]!);

  it('has decided for every service: it answers, or it holds nothing, with the reason', () => {
    expect([...listed('EXPORTERS'), ...listed('NOT_APPLICABLE')].sort()).toEqual([...services].sort());
  });

  it('gives the operator’s token `export` on exactly the services asked, each of which serves it', () => {
    expect([...SUBJECT_EXPORTERS].sort()).toEqual(listed('EXPORTERS').sort());
    for (const id of SUBJECT_EXPORTERS) {
      expect(readFileSync(new URL(`../../platform/${id}/server/app.ts`, import.meta.url), 'utf8'), id).toContain("app.get('/api/export'");
    }
  });

  it('has every module answer for itself, in front of its session gate', () => {
    for (const { id } of registry.modules) {
      const read = (file: string) => readFileSync(new URL(`../../modules/${id}/server/${file}`, import.meta.url), 'utf8');
      const app = read('app.ts');
      const mounted = app.indexOf('mountSubjectExport(app, {');
      expect(mounted, id).toBeGreaterThan(0);
      expect(mounted, `${id}: behind the gate, where the operator has no session`).toBeLessThan(app.search(/app\.use\('\/api', require\w*\(/) >>> 0);
      expect(read('subject-rows.ts'), id).toContain('export function subjectRules(');
    }
  });

  it('finds every service and module in the PII map', () => {
    const map = readFileSync(new URL('../../docs/PII-MAP.md', import.meta.url), 'utf8');
    const missing = [...registry.services, ...registry.modules].filter((p) => !new RegExp(`\\*\\*[^*\\n]*${p.n}\\b`).test(map)).map((p) => p.id);
    expect(missing).toEqual([]);
  });
});

describe('collecting a subject across the stack', () => {
  it('asks again for every other name the person is known by, and says when a bank search was not possible', async () => {
    const { impl, asked } = fakeFetch(ANSWERS);
    const opts = { subject: 'ada@acme.test', token: 't', base: 'http://localhost', fetchImpl: impl };
    const alone = await collect(manifest, opts);
    expect(alone.gaps.find((g: { source: string }) => g.source === 'ps-12-banking')?.action).toMatch(/--also/);
    const { sources, gaps } = await collect(manifest, { ...opts, also: ['DE89370400440532013000'] });
    expect(gaps.some((g: { source: string }) => g.source === 'ps-12-banking')).toBe(false);
    expect(asked.some((u) => u.includes('/banking/api/export?subject=DE89370400440532013000&org_slug=demo'))).toBe(true);
    expect(sources.filter((s: { source: string }) => s.source.startsWith('ps-')).every((s: { also: unknown[] }) => s.also.length === 1)).toBe(true);
  });

  it('says that a service it does not know has to be looked into, not that it is empty', async () => {
    const { impl } = fakeFetch(ANSWERS);
    const { gaps } = await collect({ ...manifest, services: [{ id: 'ps-99-new', routePrefix: '/new' }] }, { subject: 'x', token: 't', base: 'http://localhost', fetchImpl: impl });
    expect(gaps.find((g: { source: string }) => g.source === 'ps-99-new')?.action).toMatch(/by hand/);
  });

  it('asks exactly the services that can answer', async () => {
    const { impl, asked } = fakeFetch(ANSWERS);
    const { sources } = await collect(manifest, {
      subject: 'ada@acme.test',
      token: 't',
      base: 'http://localhost',
      fetchImpl: impl,
    });

    expect(sources.map((s: { source: string }) => s.source).filter((s: string) => s.startsWith('ps-')).sort()).toEqual([
      'ps-01-identity',
      'ps-02-workflow-engine',
      'ps-03-notification-hub',
      'ps-04-ai-platform',
      'ps-05-integration-hub',
      'ps-07-audit-log',
      'ps-11-customers',
      'ps-12-banking',
      'ps-13-browser',
    ]);
    // The subject is passed through encoded, not interpolated raw.
    expect(asked.every((url) => url.includes('subject=ada%40acme.test'))).toBe(true);
  });

  it('asks every module, with what PS-11 and PS-01 know this person by', async () => {
    const { impl, asked } = fakeFetch({
      ...ANSWERS,
      '/identity': { records: { user: [{ email: 'ada@acme.test', name: 'Ada Example' }] } },
      '/customers': { records: { parties: [{ id: 4, email: 'ada@acme.test', name: 'Example Ltd' }], merged_away: [{ id: 9, email: 'ada@old.test', name: 'Example Ltd' }] } },
    });
    const { sources, gaps } = await collect(manifest, { subject: 'ada@acme.test', also: ['DE89370400440532013000'], token: 't', base: 'http://localhost', fetchImpl: impl });
    expect(gaps.filter((g: { kind: string }) => g.kind !== 'service')).toEqual([]);
    expect(sources.map((s: { source: string }) => s.source)).toEqual(expect.arrayContaining(['mod-04-invoice-billing', 'mod-13-offers']));
    const query = new URL(asked.find((u) => u.startsWith('http://localhost:3004/api/subject-export?'))!).searchParams;
    expect(query.getAll('subject')).toEqual(['ada@acme.test']);
    expect(query.getAll('party')).toEqual(['4', '9']);
    expect(query.getAll('also')).toEqual(['DE89370400440532013000', 'ada@old.test', 'Example Ltd', 'Ada Example']);
  });

  it('reaches a module at its own address without --base, and asks for a party id by the address PS-11 has for it', async () => {
    const asked: string[] = [];
    const fetchImpl = (records: unknown) => async (url: string) => (asked.push(url), { ok: true, status: 200, json: async () => ({ module: manifest.modules.find((m: { url: string }) => url.startsWith(m.url))?.id, sections: [], files: [], records }) });
    const subjectAsked = async (records: unknown) => {
      asked.length = 0;
      await collect(manifest, { subject: '12', token: 't', fetchImpl: fetchImpl(records) });
      const url = new URL(asked.find((u) => u.startsWith(`${manifest.modules[0].url}/api/subject-export`))!);
      return [url.searchParams.get('subject'), url.searchParams.getAll('party')];
    };
    expect(await subjectAsked({ parties: [{ id: 12, email: 'ada@acme.test', name: 'Ada' }] })).toEqual(['ada@acme.test', ['12']]);
    expect(await subjectAsked({})).toEqual(['party:12', ['12']]);
  });

  it('names a module that is down, too old or somebody else, and goes on with the next', async () => {
    const ask = async (failing: string[], modules = MODULES) => {
      const { impl } = fakeFetch(ANSWERS, failing, modules);
      const { sources, gaps } = await collect(manifest, { subject: 'ada@acme.test', token: 't', base: 'http://localhost', fetchImpl: impl });
      expect(sources.map((s: { source: string }) => s.source)).toContain('mod-13-offers');
      expect(sources.map((s: { source: string }) => s.source)).not.toContain('mod-04-invoice-billing');
      return gaps.find((g: { source: string }) => g.source === 'mod-04-invoice-billing');
    };
    expect(await ask([':3004/'])).toMatchObject({ kind: 'module', reason: 'could not be asked: HTTP 503', action: expect.stringContaining('by hand') });
    // A page that answers 200 to any address is not a module with nothing to say.
    expect((await ask([], { ...MODULES, ':3004/': { answer: { ok: true } } }))?.reason).toMatch(/not a subject export/);
    expect((await ask([], { ...MODULES, ':3004/': module('mod-03-inventory-management') }))?.reason).toMatch(/not a subject export/);
  });

  it('says that the modules may have missed records when PS-11 could not name the party', async () => {
    const { impl } = fakeFetch(ANSWERS, ['/customers']);
    const { gaps } = await collect(manifest, { subject: 'ada@acme.test', token: 't', base: 'http://localhost', fetchImpl: impl });
    expect(gaps.find((g: { source: string }) => g.source === 'ps-11-customers')?.action).toMatch(/without the party ids/);
  });

  it('records a service that could not be reached as a gap, not as empty', async () => {
    // The dangerous failure: a service that is down looks like a service with
    // nothing to say, and the report would understate what is held.
    const { impl } = fakeFetch(ANSWERS, ['/notify']);
    const { sources, gaps } = await collect(manifest, {
      subject: 'ada@acme.test',
      token: 't',
      base: 'http://localhost',
      fetchImpl: impl,
    });

    expect(sources.map((s: { source: string }) => s.source)).not.toContain('ps-03-notification-hub');
    const gap = gaps.find((g: { source: string }) => g.source === 'ps-03-notification-hub');
    expect(gap?.reason).toMatch(/could not be asked/);
    expect(gap?.action).toMatch(/by hand|retry/);
  });

  it('explains the services that hold nothing addressable, rather than omitting them', async () => {
    const { impl } = fakeFetch(ANSWERS);
    const { gaps } = await collect(manifest, {
      subject: 'ada@acme.test',
      token: 't',
      base: 'http://localhost',
      fetchImpl: impl,
    });

    const payments = gaps.find((g: { source: string }) => g.source === 'ps-08-payments');
    expect(payments?.reason).toMatch(/financial records/);
    expect(payments?.action).toMatch(/^none/);

    // Every service in the stack is accounted for exactly once, either as a
    // source or as a gap — nothing is silently dropped.
    const { sources } = await collect(manifest, {
      subject: 'ada@acme.test',
      token: 't',
      base: 'http://localhost',
      fetchImpl: impl,
    });
    const accounted = [
      ...sources.map((s: { source: string }) => s.source).filter((s: string) => s.startsWith('ps-')),
      ...gaps.filter((g: { kind: string }) => g.kind === 'service').map((g: { source: string }) => g.source),
    ].sort();
    expect(accounted).toEqual(manifest.services.map((s: { id: string }) => s.id).sort());
  });
});

describe('the command', () => {
  let dir: string;
  let said: string[];
  let complained: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'export-'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    [said, complained] = [[], []];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (impl: unknown, ...more: string[]) =>
    main(['--manifest', join(dir, 'manifest.json'), '--subject', 'ada@acme.test', '--also', 'Ada', '--token', 't', '--base', 'http://localhost', ...more], {
      fetchImpl: impl as typeof fetch,
      out: { log: (line: string) => said.push(line), error: (line: string) => complained.push(line) } as unknown as Console,
    });
  const withFiles = (files: Record<string, Buffer>, more = {}) => ({ ...MODULES, ':3004/': module('mod-04-invoice-billing', more, files) });
  const report = () => JSON.parse(readFileSync(join(dir, 'ada', 'report.json'), 'utf8'));

  it('puts the report and the files into one folder nobody else can read', async () => {
    const { impl } = fakeFetch(ANSWERS, [], withFiles({ 'documents/1': Buffer.from('one'), 'documents/2': Buffer.from('two') }, { check_by_hand: [{ records: ['1', '2'] }] }));
    expect(await run(impl, '--out', join(dir, 'ada'))).toBe(0);
    expect(report()).toMatchObject({ complete: true, records_to_check_by_hand: 2 });
    const { files } = report().sources.find((s: { source: string }) => s.source === 'mod-04-invoice-billing');
    expect(files.map((f: { saved_as: string }) => readFileSync(join(dir, 'ada', f.saved_as), 'utf8'))).toEqual(['one', 'two']);
    expect([statSync(join(dir, 'ada')).mode & 0o777, statSync(join(dir, 'ada', 'report.json')).mode & 0o777, statSync(join(dir, 'ada', files[0].saved_as)).mode & 0o777]).toEqual([0o700, 0o600, 0o600]);
    expect(said.join('\n')).toMatch(/mod-04-invoice-billing: 2 record\(s\) to check by hand/);
  });

  it('lets no file name lead out of the folder', async () => {
    const bytes = Buffer.from('x');
    const { impl } = fakeFetch(ANSWERS, [], withFiles({ 'documents/1': bytes }, { files: [{ id: 'documents/1', name: '../../../../escaped.txt', sha256: sha256(bytes) }] }));
    expect(await run(impl, '--out', join(dir, 'ada'))).toBe(0);
    expect(existsSync(join(dir, 'ada', 'files', 'mod-04-invoice-billing', 'documents-1-escaped.txt'))).toBe(true);
  });

  it('fails, and names the source, while anything is missing', async () => {
    expect(await run(fakeFetch(ANSWERS, [':3013/']).impl, '--out', join(dir, 'ada'))).toBe(1);
    expect(report().complete).toBe(false);
    expect(complained.join('\n')).toMatch(/INCOMPLETE[^]*mod-13-offers: could not be asked: HTTP 503/);
  });

  it('takes no file that is not the one the module listed', async () => {
    const { impl } = fakeFetch(ANSWERS, [], withFiles({ 'documents/1': Buffer.from('cut o') }, { files: [{ id: 'documents/1', name: 'a.txt', sha256: sha256(Buffer.from('cut off')) }] }));
    expect(await run(impl, '--out', join(dir, 'ada'))).toBe(1);
    expect(complained.join('\n')).toMatch(/documents\/1 \(a\.txt\) could not be fetched/);
  });

  it('says on stdout alone that files are only listed', async () => {
    expect(await run(fakeFetch(ANSWERS, [], withFiles({ 'documents/1': Buffer.from('one') })).impl)).toBe(1);
    expect(JSON.parse(said.join('\n')).gaps).toContainEqual(expect.objectContaining({ kind: 'file', action: expect.stringContaining('--out') }));
  });

  it('never mixes two people in one folder', async () => {
    writeFileSync(join(dir, 'other.json'), '{}');
    expect(await run(fakeFetch(ANSWERS).impl, '--out', dir)).toBe(2);
    expect(existsSync(join(dir, 'report.json'))).toBe(false);
  });
});
