import { describe, expect, it } from 'vitest';
import { moduleNamed, wantedIn, wantedOf } from '../src/wanted';

/** What a tapped notification may ask the shell to open (src/wanted.ts, the same in MOD-15 and MOD-16). */

const modules = [{ id: 'mod-03-inventory-management' }, { id: 'mod-12-support-tickets' }];

describe('what a notification asks for', () => {
  it('comes from the address the service worker opens', () => {
    const address = `?open=support-tickets&path=${encodeURIComponent('/agent#ticket?ref=T-104')}`;
    expect(wantedIn(address)).toEqual({ module: 'support-tickets', path: '/agent#ticket?ref=T-104' });
    expect(wantedIn('?open=support-tickets')).toEqual({ module: 'support-tickets', path: '/' });
    expect(wantedIn('')).toBeNull();
  });

  it('names a module by its slug, as a notification does, or by its id', () => {
    expect(moduleNamed(modules, 'support-tickets')).toBe(modules[1]);
    expect(moduleNamed(modules, 'mod-03-inventory-management')).toBe(modules[0]);
    for (const none of ['tickets', 'mod-12', 'https://evil.example', '']) expect(moduleNamed(modules, none), none).toBeUndefined();
  });

  it('leads nowhere but into the module', () => {
    for (const path of ['//evil.example', 'https://evil.example', '/\\evil.example', '/\t/evil.example', 12, null, undefined]) {
      expect(wantedOf('support-tickets', path), String(path)).toEqual({ module: 'support-tickets', path: '/' });
    }
    expect(wantedOf(null, '/#x')).toBeNull();
  });
});
