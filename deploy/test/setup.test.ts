/**
 * The setup assistant (deploy/setup.mjs) and the provision.mjs helpers it
 * added: filling in customer settings, carrying secrets over on a re-run, and
 * the locks on the local server. Offline, no browser: the page only collects
 * answers, and everything it decides is decided by the functions tested here.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { carryOver, fillSettings, formatEnvValue, parseArgs, parseDotEnv, PLACEHOLDER, planStack, renderEnv } from '../provision.mjs';
import { argvOf, catalogue, commandsFor, createSetupServer, folderState, generate, loadStack, previewOf, readBackup, readCopy, saveBackup } from '../setup.mjs';

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'setup-test-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FORM = {
  customer: 'blaustern',
  domain: 'blaustern.example.com',
  acmeEmail: 'ops@example.com',
  modules: ['mod-04-invoice-billing', 'mod-13-offers'],
};
const SELLER = {
  SELLER_NAME: 'Blaustern & Co GmbH',
  SELLER_ADDRESS: 'Beispielgasse 8/15|1010 Wien|Österreich',
  SELLER_VAT_ID: 'ATU12345678',
  SELLER_EMAIL: 'office@blaustern.example.com',
};

describe('formatEnvValue', () => {
  it('writes an ordinary value as it is', () => {
    expect(formatEnvValue('SELLER_NAME', 'Müller & Söhne GmbH')).toBe('Müller & Söhne GmbH');
    expect(formatEnvValue('SELLER_NAME', "O'Brien Ltd")).toBe("O'Brien Ltd");
  });

  it('quotes what Compose would interpolate or cut at a comment', () => {
    expect(formatEnvValue('SELLER_NAME', 'Kunst #2')).toBe("'Kunst #2'");
    expect(formatEnvValue('SELLER_NAME', 'Cost$ave')).toBe("'Cost$ave'");
    expect(formatEnvValue('SELLER_NAME', ' padded')).toBe("' padded'");
  });

  it('refuses what cannot be written on one line or quoted', () => {
    expect(() => formatEnvValue('SELLER_ADDRESS', 'a\nb')).toThrow(/single line/);
    expect(() => formatEnvValue('SELLER_NAME', "O'Brien #1")).toThrow(/may not combine/);
  });

  it('round-trips through parseDotEnv', () => {
    const text = ['A=plain value', `B=${formatEnvValue('B', 'Kunst #2')}`, '# comment', '', 'C='].join('\n');
    expect(parseDotEnv(text)).toEqual({ A: 'plain value', B: 'Kunst #2', C: '' });
  });
});

describe('fillSettings', () => {
  const plan = () => planStack(parseArgs(['--customer', 'x', '--modules', 'mod-04-invoice-billing', '--domain', 'x.example.com', '--out', 'x']));

  it('fills the placeholders it is given and leaves the rest', () => {
    const filled = fillSettings(plan(), { SELLER_NAME: 'Blaustern GmbH', SELLER_VAT_ID: '  ' });
    expect(filled.settings.SELLER_NAME).toBe('Blaustern GmbH');
    expect(filled.settings.SELLER_VAT_ID).toBe(PLACEHOLDER);
    expect(filled.placeholders).not.toContain('SELLER_NAME');
    expect(filled.placeholders).toContain('SELLER_VAT_ID');
    expect(renderEnv(filled)).toContain('SELLER_NAME=Blaustern GmbH\n');
  });

  it('ignores names the plan does not ask for', () => {
    const filled = fillSettings(plan(), { NOT_A_SETTING: 'x', PLATFORM_DOMAIN_X: 'y' });
    expect(filled.settings).not.toHaveProperty('NOT_A_SETTING');
  });

  it('refuses an ACME contact that is not an email address', () => {
    expect(() => fillSettings(plan(), { ACME_EMAIL: 'nope' })).toThrow(/not an email/);
  });
});

describe('carryOver', () => {
  it('keeps every secret the old .env had and mints only the new ones', () => {
    const args = ['--customer', 'x', '--domain', 'x.example.com', '--out', 'x'];
    const first = fillSettings(planStack(parseArgs([...args, '--modules', 'mod-04-invoice-billing'])), SELLER);
    const second = planStack(parseArgs([...args, '--modules', 'mod-04-invoice-billing,mod-10-crm-lite']));
    const { plan, kept } = carryOver(second, renderEnv(first));

    for (const [name, value] of Object.entries(first.secrets)) {
      if (name in plan.secrets) expect(plan.secrets[name]).toBe(value);
    }
    expect(plan.secrets.PS12_EBICS_KEY_SECRET).toBe(first.secrets.PS12_EBICS_KEY_SECRET);
    expect(kept.length).toBeGreaterThan(0);
    // MOD-10 is new: its secrets were not in the old file, so they are fresh.
    expect(kept).not.toContain('MOD10_SESSION_SECRET');
    expect(plan.secrets.MOD10_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    // What the operator filled in last time is not asked for again.
    expect(plan.settings.SELLER_NAME).toBe(SELLER.SELLER_NAME);
    expect(plan.placeholders).not.toContain('SELLER_NAME');
  });

  it('is offered on the command line, next to --force', () => {
    expect(parseArgs([...argvOf(FORM), '--force', '--keep-secrets']).keepSecrets).toBe(true);
    expect(parseArgs(argvOf(FORM)).keepSecrets).toBe(false);
  });
});

describe('previewOf', () => {
  it('names every bad field at once, in the generator’s words', () => {
    const preview = previewOf({ customer: 'Bad Name', domain: 'nohost', modules: [], acmeEmail: 'x' });
    expect(preview.ok).toBe(false);
    expect(preview.errors.map((e: { field: string }) => e.field).sort()).toEqual(['acmeEmail', 'customer', 'domain', 'modules']);
  });

  it('offers the languages there are, and refuses another', () => {
    expect(catalogue().languages.map((l: { code: string }) => l.code)).toEqual(expect.arrayContaining(['en', 'de']));
    expect(previewOf({ ...FORM, language: 'xx' }).errors).toEqual([expect.objectContaining({ field: 'language' })]);
  });

  it('refuses a module the registry does not have', () => {
    const preview = previewOf({ ...FORM, modules: ['mod-99-nope'] });
    expect(preview.errors[0]).toMatchObject({ field: 'modules' });
  });

  it('shows the plan provision.mjs would write', () => {
    const out = join(tmp(), 'stack');
    const preview = previewOf({ ...FORM, out });
    expect(preview.ok).toBe(true);
    const plan = preview.plan!;
    expect(plan.out).toBe(out);
    expect(plan.folder).toBe('missing');
    expect(plan.dns).toEqual(['blaustern.example.com', 'invoicing.blaustern.example.com', 'offers.blaustern.example.com']);
    expect(plan.services.map((s: { id: string }) => s.id)).toContain('ps-12-banking');
    expect(plan.settings.map((s: { name: string }) => s.name)).toEqual(expect.arrayContaining(['SELLER_NAME', 'SELLER_VAT_ID']));
    expect(plan.settings.map((s: { name: string }) => s.name)).not.toContain('PLATFORM_DOMAIN');
    expect(plan.bridges).toEqual([{ from: 'MOD-04', to: 'MOD-13' }]);
    expect(plan.memory.recommendGb).toBeGreaterThanOrEqual(2);
  });

  it('offers MOD-08 the other selected modules as its source', () => {
    const preview = previewOf({ ...FORM, modules: ['mod-04-invoice-billing', 'mod-08-reporting-suite'], out: join(tmp(), 's') });
    expect(preview.plan!.acceptsSource).toEqual(['mod-08-reporting-suite']);
    expect(preview.plan!.sourceCandidates.map((c: { id: string }) => c.id)).toEqual(['mod-04-invoice-billing']);
  });
});

describe('AI on the server in the assistant', () => {
  const AI = { ...FORM, modules: ['mod-18-ai-agents'] };

  it('is offered only where PS-04 runs, and counts the engine into the memory', () => {
    expect(previewOf({ ...FORM, modules: ['mod-13-offers'], out: join(tmp(), 'a') }).plan!.hasAi).toBe(false);
    const without = previewOf({ ...AI, out: join(tmp(), 'b') }).plan!;
    expect(without.hasAi).toBe(true);
    expect(without.localModels.map((m: { id: string }) => m.id)).toContain('qwen3.5-4b');
    const withModel = previewOf({ ...AI, localModel: 'qwen3.5-4b', out: join(tmp(), 'c') }).plan!;
    expect(withModel.localModel).toEqual({ id: 'qwen3.5-4b', gpu: false, memoryMb: 5324 });
    expect(withModel.memory.mb - without.memory.mb).toBeGreaterThanOrEqual(5324);
  });

  it('says what is wrong at the field', () => {
    expect(previewOf({ ...AI, localModel: 'llama3' }).errors).toEqual([expect.objectContaining({ field: 'localModel' })]);
  });

  it('keeps the choice when the stack is opened again', () => {
    const out = join(tmp(), 'stack');
    generate({ ...AI, localModel: 'gemma4-e4b', localModelGpu: true, out }, { settings: {} });
    const { form } = loadStack(out);
    expect(form).toMatchObject({ localModel: 'gemma4-e4b', localModelGpu: true });
    expect(argvOf(form)).toEqual(expect.arrayContaining(['--local-model', 'gemma4-e4b', '--local-model-gpu']));
  });
});

describe('generate', () => {
  it('writes a stack whose .env needs no editing', () => {
    const out = join(tmp(), 'stack');
    const result = generate({ ...FORM, out }, { settings: SELLER });
    expect(result.placeholders).toEqual([]);
    const env = parseDotEnv(readFileSync(join(out, '.env'), 'utf8'));
    expect(env.SELLER_NAME).toBe(SELLER.SELLER_NAME);
    expect(env.ACME_EMAIL).toBe('ops@example.com');
    expect(readFileSync(join(out, '.env'), 'utf8')).not.toContain(PLACEHOLDER);
    expect(result.credentials.map((c: { n: string }) => c.n)).toEqual(['MOD-04', 'MOD-13']);
    expect(result.credentials[0].password).toBe(env.MOD04_ADMIN_PASSWORD);
  });

  it('will not write over a stack unless told to, and then keeps its secrets', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, out }, { settings: SELLER });
    const before = parseDotEnv(readFileSync(join(out, '.env'), 'utf8'));
    expect(folderState(out)).toBe('stack');
    expect(() => generate({ ...FORM, out })).toThrow(/not empty/);

    const again = generate({ ...FORM, modules: [...FORM.modules, 'mod-10-crm-lite'], out }, { overwrite: true });
    const after = parseDotEnv(readFileSync(join(out, '.env'), 'utf8'));
    expect(after.PS12_EBICS_KEY_SECRET).toBe(before.PS12_EBICS_KEY_SECRET);
    expect(after.MOD04_ADMIN_PASSWORD).toBe(before.MOD04_ADMIN_PASSWORD);
    expect(after.SELLER_VAT_ID).toBe(SELLER.SELLER_VAT_ID);
    expect(after.MOD10_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(again.kept).toBeGreaterThan(0);
  });

  it('rotates everything only when explicitly asked to', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, out }, { settings: SELLER });
    const before = parseDotEnv(readFileSync(join(out, '.env'), 'utf8'));
    generate({ ...FORM, out }, { overwrite: true, keepSecrets: false, settings: SELLER });
    const after = parseDotEnv(readFileSync(join(out, '.env'), 'utf8'));
    expect(after.PS12_EBICS_KEY_SECRET).not.toBe(before.PS12_EBICS_KEY_SECRET);
  });

  it('reads a generated stack back into the form', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, language: 'de', out }, { settings: SELLER });
    const { form, settings } = loadStack(out);
    expect(form).toMatchObject({ language: 'de', customer: 'blaustern', domain: 'blaustern.example.com', acmeEmail: 'ops@example.com', modules: FORM.modules, out });
    expect(settings).toMatchObject(SELLER);
  });
});

describe('backups', () => {
  it('writes targets into backup.env and keeps the passphrase it was provisioned with', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, out }, { settings: SELLER });
    const before = readBackup(out);
    expect(before.passphrase.length).toBeGreaterThanOrEqual(16);
    const saved = saveBackup(out, { targets: ['/mnt/nas/backups', 'sftp://backup@nas.local/backups/0815'], heartbeatUrl: 'https://hc.example/ping' });
    expect(saved.targets).toEqual(['/mnt/nas/backups', 'sftp://backup@nas.local/backups/0815']);
    expect(saved.passphrase).toBe(before.passphrase);
    expect(saved.heartbeatUrl).toBe('https://hc.example/ping');
  });

  it('puts the old file back when the nightly run would refuse the new one', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, out }, { settings: SELLER });
    const file = join(out, 'backup.env');
    const original = readFileSync(file, 'utf8');
    expect(() => saveBackup(out, { targets: ['/mnt/nas'], alertUrl: 'not-a-url' })).toThrow(/http/);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('only touches a folder this generator wrote', () => {
    expect(() => readBackup(tmp())).toThrow(/manifest/);
  });
});

describe('commands the page may start', () => {
  it('are fixed programs around a stack folder', () => {
    const out = join(tmp(), 'stack');
    generate({ ...FORM, out }, { settings: SELLER });
    const [smoke] = commandsFor('smoke', out);
    expect(smoke.cmd).toBe(process.execPath);
    expect(smoke.args).toEqual([expect.stringMatching(/smoke-stack\.mjs$/), '--manifest', join(out, 'manifest.json')]);
    expect(commandsFor('compose-up', out)[0]).toMatchObject({ cmd: 'docker', args: ['compose', 'up', '-d', '--build'], cwd: out });
    expect(() => commandsFor('rm -rf', out)).toThrow(/unknown job/);
    expect(() => commandsFor('smoke', tmp())).toThrow(/manifest/);
  });
});

describe('catalogue', () => {
  it('explains every module and service in English and German', () => {
    const cat = catalogue(readCopy());
    const invoicing = cat.modules.find((m: { id: string }) => m.id === 'mod-04-invoice-billing')!;
    expect(invoicing.title.de).toBe('Rechnung & Abrechnung');
    expect(invoicing.body.en).toMatch(/invoices/);
    expect(cat.services.find((s: { id: string }) => s.id === 'ps-01-identity')!.purpose.de).not.toBe('');
  });
});

describe('the local server', () => {
  async function serve() {
    const { server, token } = createSetupServer({ token: 'a'.repeat(48), copy: { en: {}, de: {} } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const call = (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
      new Promise<{ status: number; json: () => unknown; text: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });
    return { server, token, port, call };
  }
  const servers: { close: () => void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it('serves the page, and the API only with the token', async () => {
    const s = await serve();
    servers.push(s.server);
    const page = await s.call('/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<script src="/app.js"');
    expect((await s.call('/api/catalogue')).status).toBe(401);
    expect((await s.call('/api/catalogue', { headers: { 'X-Setup-Token': 'b'.repeat(48) } })).status).toBe(401);
    const ok = await s.call('/api/catalogue', { headers: { 'X-Setup-Token': s.token } });
    expect(ok.status).toBe(200);
    expect((ok.json() as { modules: unknown[] }).modules.length).toBeGreaterThan(0);
  });

  it('refuses a foreign Host header (DNS rebinding)', async () => {
    const s = await serve();
    servers.push(s.server);
    const res = await s.call('/', { headers: { Host: `evil.example:${s.port}` } });
    expect(res.status).toBe(421);
  });

  it('takes POSTs as JSON only, so a cross-site form cannot post', async () => {
    const s = await serve();
    servers.push(s.server);
    const form = await s.call('/api/preview', { method: 'POST', headers: { 'X-Setup-Token': s.token, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=b' });
    expect(form.status).toBe(415);
    const json = await s.call('/api/preview', { method: 'POST', headers: { 'X-Setup-Token': s.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ form: { ...FORM, out: join(tmp(), 'x') } }) });
    expect(json.status).toBe(200);
    expect((json.json() as { ok: boolean }).ok).toBe(true);
  });

  it('serves nothing outside its own three files', async () => {
    const s = await serve();
    servers.push(s.server);
    expect((await s.call('/../setup.mjs')).status).toBe(404);
    expect((await s.call('/setup.mjs')).status).toBe(404);
  });
});

// Keep the helper honest: a stray FILL-ME-IN in a written value would reach an invoice.
it('never writes the placeholder for a value the operator gave', () => {
  const out = join(tmp(), 'stack');
  generate({ ...FORM, out }, { settings: { ...SELLER, SELLER_NAME: PLACEHOLDER } });
  expect(parseDotEnv(readFileSync(join(out, '.env'), 'utf8')).SELLER_NAME).toBe(PLACEHOLDER);
});
