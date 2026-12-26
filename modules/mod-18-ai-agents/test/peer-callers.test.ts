import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { peerCaller, peerCallersFromEnv, peerMay } from '../server/peer-callers.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

describe('which module may ask for what', () => {
  const callers = peerCallersFromEnv({
    PEER_TOKEN: 'own-token',
    PEER_CALLERS: `mod-15-workspace:${sha('shell')}:read,session mod-04-invoice-billing:${sha('billing')}:transfer`,
  });

  it('lets each caller do what it is listed for, and nothing else', () => {
    expect(peerMay(callers, 'shell', 'session')).toBe(true);
    expect(peerMay(callers, 'shell', 'read')).toBe(true);
    expect(peerMay(callers, 'shell', 'transfer')).toBe(false);
    expect(peerMay(callers, 'billing', 'transfer')).toBe(true);
    // The one that matters: a module that hands records over signs nobody in.
    expect(peerMay(callers, 'billing', 'session')).toBe(false);
  });

  it('accepts neither its own token, nor a hash it holds, nor nothing', () => {
    for (const given of ['own-token', sha('shell'), '', undefined, ['shell']]) expect(peerMay(callers, given, 'read')).toBe(false);
  });

  it('falls back to the one token of a hand-made set-up, and to nobody', () => {
    const shared = peerCallersFromEnv({ PEER_TOKEN: 'shared' });
    expect(peerMay(shared, 'shared', 'session')).toBe(true);
    expect(peerMay(shared, 'other', 'session')).toBe(false);
    expect(peerMay(peerCallersFromEnv({}), 'shared', 'read')).toBe(false);
    // Listed as "no callers" is nobody, not the fallback.
    expect(peerMay(peerCallersFromEnv({ PEER_TOKEN: 'shared', PEER_CALLERS: '' }), 'shared', 'read')).toBe(false);
  });

  it('hands out a person\'s record to a listed caller only, never on a shared token', () => {
    expect(peerMay(peerCallersFromEnv({ PEER_TOKEN: 'shared' }), 'shared', 'export')).toBe(false);
    const listed = peerCallersFromEnv({ PEER_CALLERS: `operator:${sha('op')}:export mod-15-workspace:${sha('shell')}:read,session` });
    expect(peerCaller(listed, 'op', 'export')).toBe('operator');
    expect(peerCaller(listed, 'op', 'read')).toBeNull();
    expect(peerCaller(listed, 'shell', 'export')).toBeNull();
  });

  it('refuses to start on an entry it cannot read', () => {
    for (const PEER_CALLERS of ['mod-15-workspace', 'mod-15-workspace:shell:read', `mod-15-workspace:${sha('x')}:`, `mod-15-workspace:${sha('x')}:admin`]) {
      expect(() => peerCallersFromEnv({ PEER_CALLERS }), PEER_CALLERS).toThrow(/PEER_CALLERS/);
    }
  });

  it('asks for the session scope on every route that signs somebody in', () => {
    const app = readFileSync(new URL('../server/app.ts', import.meta.url), 'utf8');
    for (const [, route, scope] of app.matchAll(/app\.\w+\('(\/api\/session\/[^']+)'[^]*?requireServiceToken\(req(?:, '(\w+)')?\)/g)) {
      expect(scope, route).toBe('session');
    }
  });
});
