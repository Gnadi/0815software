import { describe, expect, it } from 'vitest';
import { configFromEnv } from '../server/config.js';

describe('BROWSER_SANDBOX', () => {
  it('keeps Chromium\u2019s own sandbox unless the container is named as one', () => {
    expect(configFromEnv({}).containerIsSandbox).toBe(false);
    expect(configFromEnv({ BROWSER_SANDBOX: '' }).containerIsSandbox).toBe(false);
    expect(configFromEnv({ BROWSER_SANDBOX: 'chromium' }).containerIsSandbox).toBe(false);
    expect(configFromEnv({ BROWSER_SANDBOX: 'container' }).containerIsSandbox).toBe(true);
  });

  it('refuses a word it does not know: a typo must not decide about a sandbox', () => {
    expect(() => configFromEnv({ BROWSER_SANDBOX: 'Container' })).toThrow(/BROWSER_SANDBOX/);
    expect(() => configFromEnv({ BROWSER_SANDBOX: 'none' })).toThrow(/BROWSER_SANDBOX/);
  });
});
