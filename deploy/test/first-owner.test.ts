/**
 * Production PS-01 loads no demo accounts: the stack gets its own organization
 * and one owner, from the .env the generator writes. These pin that the
 * generator always provides them, and that a re-provision keeps them.
 */
import { describe, expect, it } from 'vitest';
import { carryOver, parseArgs, planStack, renderEnv, renderReadme } from '../provision.mjs';

const ARGS = ['--customer', 'blaustern', '--domain', 'erp.blaustern.example', '--modules', 'mod-03-inventory-management', '--out', '/tmp/unused'];

describe('the first owner', () => {
  it('is named in .env and handed to PS-01 with a generated password', () => {
    const plan = planStack(parseArgs(ARGS));
    const ps01 = plan.services.find((s: { service: { id: string } }) => s.service.id === 'ps-01-identity')!;
    expect(ps01.env).toMatchObject({ OWNER_ORG: '${IDENTITY_ORG}', OWNER_EMAIL: '${OWNER_EMAIL}', OWNER_PASSWORD: '${PS01_OWNER_PASSWORD}' });
    expect(ps01.env).not.toHaveProperty('DEMO_DATA');
    const env = renderEnv(plan);
    expect(env).toContain('OWNER_EMAIL=admin@erp.blaustern.example\n');
    expect(env).toMatch(/^PS01_OWNER_PASSWORD=[0-9a-f]{64}$/m);
    expect(renderReadme(plan)).toContain('sign in as `admin@erp.blaustern.example` with `PS01_OWNER_PASSWORD`');
  });

  it('takes --owner-email, and refuses one that is no address', () => {
    expect((planStack(parseArgs([...ARGS, '--owner-email', 'Chefin@Blaustern.example'])).settings as Record<string, string>).OWNER_EMAIL).toBe('chefin@blaustern.example');
    expect(() => parseArgs([...ARGS, '--owner-email', 'chefin'])).toThrow(/not an email address/);
  });

  it('keeps the owner a re-provision finds — PS-01 read them once and will not again', () => {
    const before = planStack(parseArgs([...ARGS, '--owner-email', 'chefin@blaustern.example']));
    const after = carryOver(planStack(parseArgs(ARGS)), renderEnv(before)).plan;
    expect(after.settings.OWNER_EMAIL).toBe('chefin@blaustern.example');
    expect(after.secrets.PS01_OWNER_PASSWORD).toBe(before.secrets.PS01_OWNER_PASSWORD);
  });
});
