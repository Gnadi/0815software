import type { SiteRule } from '../shared/types.js';
import { insideAddress } from './outbound.js';

/**
 * Where a browser session may go (AI-AGENTS-BROWSER § 4, rules 1 and 3) and
 * where a person may sign in (§ 4b). The same rule as PS-05's web connector:
 * `public` minus a block list for research, or a list; a run that also holds
 * company data reads only the list, whatever the rule says, so a page cannot
 * talk the agent into carrying data off to an address it made up.
 */

/** `https://Portal.Example.at/x` → `portal.example.at`; null when it is not a hostname. */
export function normalizeSite(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (host === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/^\*\./, '').replace(/\/.*$/, '').replace(/\.$/, '');
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host) ? host : null;
}

/**
 * `http://Preview.Firma.intern:3000/app` → `http://preview.firma.intern:3000`;
 * null when it is not an http(s) address. Internal names and addresses are
 * fine here — a preview usually is one; the exact origin is what is allowed.
 */
export function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** Whether `url` is on one of these exact origins. */
export function onOrigin(url: string, origins: readonly string[]): boolean {
  if (origins.length === 0) return false;
  try {
    return origins.includes(new URL(url).origin.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Whether the browser may connect to `host:port`, resolved to `address`
 * (server/outbound.ts): the public internet, or a preview by its exact
 * origin. Decided on the address, so a public name that points inside the
 * network is no way in — for a page, a worker or a WebSocket alike.
 */
export function mayConnect(host: string, port: number, address: string, previews: readonly string[] = []): boolean {
  if (['http', 'https'].some((scheme) => onOrigin(`${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}`, previews))) return true;
  return !privateHost(host) && !insideAddress(address);
}

/** The previews a session may reach: those its approval names AND this service allows. */
export function effectivePreviews(rule: SiteRule, allowed: readonly string[]): string[] {
  return (rule.preview_sites ?? []).filter((o) => allowed.includes(o));
}

/** A site and its subdomains. */
export function siteMatches(host: string, sites: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return sites.some((s) => h === s || h.endsWith(`.${s}`));
}

/** IP literals and names that only mean something inside a network: never, whatever the rule. */
function privateHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^\[?[0-9a-f:]+\]?$/i.test(host) && host.includes(':')) return true; // IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4 literal: an address, not a website
  return !host.includes('.');
}

/**
 * What a page may fetch besides documents — images, scripts, XHR — comes
 * from anywhere public (CDNs are the norm), but never from inside the
 * network: the browser shares a network with the stack's own services, and
 * a page must not be able to send them requests through it.
 */
export function resourceRefusal(url: string, previews: readonly string[] = []): string | null {
  // A preview's own scripts and API calls are part of what is checked.
  if (onOrigin(url, previews)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not a web address';
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return `${parsed.protocol} addresses are not fetched`;
  return privateHost(parsed.hostname.toLowerCase()) ? `${parsed.hostname} is not a public address` : null;
}

/** Why the session may not load `url`, or null when it may. */
export function visitRefusal(url: string, rule: SiteRule, companyData: boolean, previews: readonly string[] = []): string | null {
  // Named twice — by the approval and by whoever runs this service — and exact: the one opening into the network.
  if (onOrigin(url, previews)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not a web address';
  }
  // about:blank is where every tab starts; data: and file: carry no website.
  if (parsed.href === 'about:blank') return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return `${parsed.protocol} addresses are not opened`;
  const host = parsed.hostname.toLowerCase();
  if (privateHost(host)) return `${host} is not a public website`;
  if (companyData || rule.rule === 'list') {
    if (siteMatches(host, rule.allowed_sites)) return null;
    return companyData ? `${host} is not on the list of websites — a run that also reads company data opens only those` : `${host} is not on the list of approved websites`;
  }
  return siteMatches(host, rule.blocked_sites) ? `${host} is on the block list` : null;
}

/**
 * Sign-in services a portal sends people to: reaching one is a sign-in page
 * whatever the page looks like. They still need their own login-list entry.
 */
export const IDENTITY_PROVIDERS = [
  'login.microsoftonline.com',
  'login.live.com',
  'accounts.google.com',
  'appleid.apple.com',
  'id.atlassian.com',
  'github.com/login',
  'auth0.com',
  'okta.com',
];

export function isIdentityProvider(url: string): boolean {
  try {
    const u = new URL(url);
    const hostPath = `${u.hostname}${u.pathname}`;
    return IDENTITY_PROVIDERS.some((p) => (p.includes('/') ? hostPath.startsWith(p) : siteMatches(u.hostname, [p])));
  } catch {
    return false;
  }
}

/**
 * Sign-in only on the login list, exact hostname — reading anywhere is not
 * signing in anywhere (§ 4b, phishing through the agent). A site the person
 * confirmed for themselves counts only where the approval allows that.
 */
export function mayLogin(host: string, rule: SiteRule, confirmedByPerson: boolean): boolean {
  if (rule.login_sites.includes(host.toLowerCase())) return true;
  return rule.self_confirm_logins && confirmedByPerson;
}

/** A rule as it arrives: checked, hostnames normalised; throws with the field at fault. */
export function parseRule(raw: unknown): SiteRule {
  const o = (raw ?? {}) as Record<string, unknown>;
  const list = (key: string): string[] => {
    const v = o[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 500) throw new RuleError(key, 'must be a list of at most 500 websites');
    const out: string[] = [];
    for (const item of v) {
      const host = typeof item === 'string' ? normalizeSite(item) : null;
      if (!host) throw new RuleError(key, `"${String(item).slice(0, 60)}" is not a website`);
      out.push(host);
    }
    return [...new Set(out)];
  };
  if (o.rule !== 'public' && o.rule !== 'list') throw new RuleError('rule', 'must be public or list');
  const previews: string[] = [];
  if (o.preview_sites !== undefined) {
    if (!Array.isArray(o.preview_sites) || o.preview_sites.length > 20) throw new RuleError('preview_sites', 'must be a list of at most 20 addresses');
    for (const item of o.preview_sites) {
      const origin = typeof item === 'string' ? normalizeOrigin(item) : null;
      if (!origin) throw new RuleError('preview_sites', `"${String(item).slice(0, 60)}" is not an http(s) address`);
      previews.push(origin);
    }
  }
  const rule: SiteRule = {
    rule: o.rule,
    allowed_sites: list('allowed_sites'),
    blocked_sites: list('blocked_sites'),
    login_sites: list('login_sites'),
    self_confirm_logins: o.self_confirm_logins === true,
    ...(previews.length > 0 ? { preview_sites: [...new Set(previews)] } : {}),
  };
  if (rule.rule === 'list' && rule.allowed_sites.length === 0) throw new RuleError('allowed_sites', 'a list rule needs at least one website');
  return rule;
}

export class RuleError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}
