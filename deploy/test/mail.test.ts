/**
 * How a generated stack sends mail (`--mail`, docs/NETWORK.md): PS-03 is the
 * only sender, so the choice lands on PS-03 alone, its settings are asked for
 * like any other, and a regenerated stack keeps what the operator filled in.
 * A stack in the company network needs its own mail server for this; without
 * a choice nothing is sent, and the README says so rather than leave invites
 * to vanish.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { carryOver, fillSettings, MAIL_SETTINGS, parseArgs, planStack, renderCompose, renderEnv, renderManifest, renderReadme, writeStack } from '../provision.mjs';

const BASE = ['--customer', 'firma', '--domain', 'erp.firma.at', '--modules', 'mod-04-invoice-billing', '--out', '/tmp/unused'];
const plan = (...extra: string[]) => planStack(parseArgs([...BASE, ...extra]), { secret: () => 's'.repeat(64) });
const ps03 = (p: ReturnType<typeof plan>) => p.services.find(({ service }: { service: { id: string } }) => service.id === 'ps-03-notification-hub');

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('choosing how a stack sends mail', () => {
  it('sends none by default and says so in the README', () => {
    const p = plan();
    expect(p.mail).toBe('none');
    for (const name of [...MAIL_SETTINGS.smtp, ...MAIL_SETTINGS.resend]) expect(p.settings).not.toHaveProperty(name);
    expect(renderReadme(p)).toMatch(/## Email[\s\S]*Nothing is sent/);
  });

  it('refuses a transport it does not know', () => {
    expect(() => parseArgs([...BASE, '--mail', 'sendmail'])).toThrow(/--mail/);
  });

  it('asks for the mail server and sender with SMTP, and passes every setting to PS-03 only', () => {
    const p = plan('--mail', 'smtp');
    expect(p.mail).toBe('smtp');
    expect(p.placeholders).toEqual(expect.arrayContaining(['SMTP_HOST', 'MAIL_FROM']));
    expect(p.settings).toHaveProperty('SMTP_SECURE', 'starttls');
    const compose = renderCompose(p);
    for (const name of MAIL_SETTINGS.smtp) expect(compose).toContain(`${name}: "\${${name}}"`);
    // Exactly one service reads them: a module given SMTP_PASSWORD would hold a secret it never uses.
    expect(compose.split('SMTP_PASSWORD: ').length - 1).toBe(1);
    // One folder of certs/, not the one with the private keys in it.
    expect(compose).toContain('./certs/mail:/certs:ro');
    expect(compose).not.toContain('./certs:/certs');
    expect(renderEnv(p)).toMatch(/^SMTP_HOST=FILL-ME-IN/m);
    expect(JSON.parse(renderManifest(p)).mail).toBe('smtp');
    expect(renderReadme(p)).toMatch(/## Email[\s\S]*SMTP_HOST/);
  });

  it('asks for the key and sender with Resend, and names the host it reaches', () => {
    const p = plan('--mail', 'resend');
    expect(p.placeholders).toEqual(expect.arrayContaining(['RESEND_API_KEY', 'MAIL_FROM']));
    expect(p.settings).not.toHaveProperty('SMTP_HOST');
    expect(renderCompose(p)).toContain('RESEND_API_KEY: "${RESEND_API_KEY}"');
    expect(renderReadme(p)).toMatch(/api\.resend\.com/);
  });

  it('ignores the choice where no service sends mail', () => {
    const p = planStack(parseArgs(['--customer', 'a', '--domain', 'a.firma.at', '--modules', 'mod-05-employee-directory', '--out', '/tmp/x', '--mail', 'smtp']), { secret: () => 's'.repeat(64) });
    expect(ps03(p)).toBeUndefined();
    expect(p.mail).toBe('none');
    expect(p.settings).not.toHaveProperty('SMTP_HOST');
  });

  it('checks the sender and the encryption before the stack is written', () => {
    const p = plan('--mail', 'smtp');
    expect(() => fillSettings(p, { MAIL_FROM: 'erp' })).toThrow(/MAIL_FROM .* not an email/);
    expect(() => fillSettings(p, { SMTP_SECURE: 'ssl' })).toThrow(/starttls, tls or none/);
    const filled = fillSettings(p, { SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'erp@firma.at', SMTP_SECURE: 'tls' });
    expect(filled.placeholders).toEqual(expect.not.arrayContaining(['SMTP_HOST', 'MAIL_FROM']));
  });

  it('keeps the mail settings the operator filled in when the stack is generated again', () => {
    const old = renderEnv(fillSettings(plan('--mail', 'smtp'), { SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'erp@firma.at', SMTP_SECURE: 'tls', SMTP_USER: 'erp' }));
    const again = carryOver(plan('--mail', 'smtp'), old);
    expect(again.plan.settings).toMatchObject({ SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'erp@firma.at', SMTP_SECURE: 'tls', SMTP_USER: 'erp' });
  });

  it('creates the certs folder for a company CA when it writes an SMTP stack', () => {
    const out = mkdtempSync(join(tmpdir(), 'mail-test-'));
    tmpDirs.push(out);
    writeStack(planStack(parseArgs([...BASE.slice(0, -1), join(out, 'stack'), '--mail', 'smtp']), { secret: () => 's'.repeat(64) }), join(out, 'stack'));
    const certs = join(out, 'stack', 'certs');
    // certs/ is private; the part PS-03 mounts is not, because PS-03 is not root.
    expect(statSync(certs).mode & 0o077).toBe(0);
    expect(statSync(join(certs, 'mail')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(out, 'stack', '.env'), 'utf8')).toMatch(/^MAIL_FROM=FILL-ME-IN/m);
  });
});

it('takes the company root of an older stack along, or PS-03 would not start after the update', () => {
  const out = mkdtempSync(join(tmpdir(), 'mail-test-'));
  tmpDirs.push(out);
  const dir = join(out, 'stack');
  mkdirSync(join(dir, 'certs'), { recursive: true });
  writeFileSync(join(dir, 'certs', 'ca.crt'), 'COMPANY ROOT', { mode: 0o600 });
  writeStack(planStack(parseArgs([...BASE.slice(0, -1), dir, '--mail', 'smtp']), { secret: () => 's'.repeat(64) }), dir);
  expect(readFileSync(join(dir, 'certs', 'mail', 'ca.crt'), 'utf8')).toBe('COMPANY ROOT');
  expect(statSync(join(dir, 'certs', 'mail', 'ca.crt')).mode & 0o777).toBe(0o644);
});

describe('the setup assistant and mail', () => {
  const FORM = { customer: 'firma', domain: 'erp.firma.at', modules: ['mod-04-invoice-billing'] };

  it('offers the choice only where PS-03 runs, and asks for its settings', async () => {
    const { previewOf } = await import('../setup.mjs');
    expect(previewOf(FORM).plan!.hasMail).toBe(true);
    expect(previewOf({ ...FORM, modules: ['mod-05-employee-directory'] }).plan!.hasMail).toBe(false);
    const smtp = previewOf({ ...FORM, mail: 'smtp' });
    expect(smtp.plan!.mail).toBe('smtp');
    const settings = smtp.plan!.settings as { name: string; required: boolean }[];
    expect(settings.filter((s) => s.required).map((s) => s.name)).toEqual(expect.arrayContaining(['SMTP_HOST', 'MAIL_FROM']));
    expect(settings.find((s) => s.name === 'SMTP_PASSWORD')!.required).toBe(false);
    expect(previewOf({ ...FORM, mail: 'pigeon' }).errors.map((e: { field: string }) => e.field)).toEqual(['mail']);
  });

  it('reads the choice back from a stack', async () => {
    const { generate, loadStack } = await import('../setup.mjs');
    const out = mkdtempSync(join(tmpdir(), 'mail-test-'));
    tmpDirs.push(out);
    generate({ ...FORM, mail: 'smtp', out: join(out, 'stack') }, { settings: { SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'erp@firma.at' } });
    const loaded = loadStack(join(out, 'stack'));
    expect(loaded.form).toMatchObject({ mail: 'smtp' });
    expect(loaded.settings).toMatchObject({ SMTP_HOST: 'mail.firma.internal', MAIL_FROM: 'erp@firma.at' });
  });
});
