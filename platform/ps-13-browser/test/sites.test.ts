import { describe, expect, it } from 'vitest';
import type { SiteRule } from '../shared/types.js';
import { isIdentityProvider, mayLogin, parseRule, resourceRefusal, visitRefusal } from '../server/sites.js';

const PUBLIC: SiteRule = { rule: 'public', allowed_sites: ['portal.example.at'], blocked_sites: ['evil.example'], login_sites: ['portal.example.at'], self_confirm_logins: false };

describe('where a session may go', () => {
  it('never to an address that only means something inside a network', () => {
    for (const url of ['http://localhost/', 'http://ps-01-identity:4001/', 'http://10.0.0.1/', 'http://[::1]/', 'http://printer.local/', 'http://db.internal/', 'http://169.254.169.254/latest/meta-data']) {
      expect(visitRefusal(url, PUBLIC, false), url).toMatch(/not a public website/);
    }
    expect(visitRefusal('file:///etc/passwd', PUBLIC, false)).toMatch(/file: addresses/);
    expect(visitRefusal('javascript:alert(1)', PUBLIC, false)).toMatch(/javascript: addresses/);
    expect(visitRefusal('about:blank', PUBLIC, false)).toBeNull();
  });

  it('lets a page fetch from anywhere public, never from inside the network', () => {
    for (const url of ['http://ps05:4005/api/gateway/call', 'http://172.18.0.4/', 'ws://localhost:9222/devtools', 'http://[fd00::1]/', 'file:///etc/passwd']) {
      expect(resourceRefusal(url), url).not.toBeNull();
    }
    for (const url of ['https://cdn.example.net/app.js', 'data:image/png;base64,AA==', 'blob:https://shop.example/1', 'wss://push.example.com/']) {
      expect(resourceRefusal(url), url).toBeNull();
    }
  });

  it('anywhere public but the block list — or only the list, with company data or a list rule', () => {
    expect(visitRefusal('https://news.example/', PUBLIC, false)).toBeNull();
    expect(visitRefusal('https://www.evil.example/', PUBLIC, false)).toMatch(/block list/);
    expect(visitRefusal('https://news.example/', PUBLIC, true)).toMatch(/reads company data/);
    expect(visitRefusal('https://shop.portal.example.at/', PUBLIC, true)).toBeNull();
    expect(visitRefusal('https://news.example/', { ...PUBLIC, rule: 'list' }, false)).toMatch(/approved websites/);
  });

  it('signs in only on the exact login site, or one the person confirmed where allowed', () => {
    expect(mayLogin('portal.example.at', PUBLIC, false)).toBe(true);
    // A subdomain is another site: reading is not signing in.
    expect(mayLogin('login.portal.example.at', PUBLIC, false)).toBe(false);
    expect(mayLogin('other.example', PUBLIC, true)).toBe(false);
    expect(mayLogin('other.example', { ...PUBLIC, self_confirm_logins: true }, true)).toBe(true);
  });

  it('knows the sign-in services portals send people to', () => {
    expect(isIdentityProvider('https://login.microsoftonline.com/common/oauth2')).toBe(true);
    expect(isIdentityProvider('https://github.com/login?return_to=x')).toBe(true);
    expect(isIdentityProvider('https://github.com/anthropics')).toBe(false);
  });

  it('reads a rule as it arrives, or says which field is wrong', () => {
    expect(parseRule({ rule: 'list', allowed_sites: ['https://Portal.Example.at/x', 'portal.example.at'] })).toEqual({ rule: 'list', allowed_sites: ['portal.example.at'], blocked_sites: [], login_sites: [], self_confirm_logins: false });
    expect(() => parseRule({ rule: 'list' })).toThrow(/at least one/);
    expect(() => parseRule({ rule: 'public', login_sites: ['not a site'] })).toThrow(/not a website/);
  });
});
