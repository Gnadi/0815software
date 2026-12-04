import { describe, expect, it } from 'vitest';
import { checkEgressTarget, type EgressPolicy } from '../server/egress.js';

/**
 * An IPv6 literal can carry an IPv4 address, and `new URL()` rewrites the
 * dotted form into hex (`[::ffff:127.0.0.1]` → `[::ffff:7f00:1]`). Each case
 * here goes through the URL parser exactly as a configured target would.
 */

const BLOCKING: EgressPolicy = { mode: 'block', allowHosts: new Set() };
const noDns = async (): Promise<string[]> => {
  throw new Error('a literal address must not be looked up');
};

describe('IPv6 forms that embed an IPv4 address', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[::ffff:10.0.0.5]:8080/',
    'http://[::7f00:1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[64:ff9b::192.168.1.1]/',
    'http://[2002:7f00:1::]/',
    'http://[2002:a9fe:a9fe::1]/',
    'http://[::]/',
    'http://[::1]/',
    'http://[fec0::1]/',
    'http://[0:0:0:0:0:ffff:7f00:1]/',
    // Teredo, refused whatever it embeds: the RFC 4380 example (a public
    // server, the obscured client 192.0.2.45), the bare prefix, and one whose
    // server and obscured client are both 127.0.0.1.
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/',
    'http://[2001::]/',
    'http://[2001:0:7f00:1::80ff:fffe]/',
  ])('refuses %s', async (url) => {
    const verdict = await checkEgressTarget(url, BLOCKING, noDns);
    expect(verdict.allowed).toBe(false);
  });

  it.each([
    'https://[::ffff:8.8.8.8]/',
    'https://[64:ff9b::808:808]/',
    'https://[2002:808:808::1]/',
    'https://[2606:4700:4700::1111]/',
    // Outside 2001::/32, a neighbour of Teredo that is an ordinary public address.
    'https://[2001:4860:4860::8888]/',
  ])('allows %s, whose embedded address is public', async (url) => {
    const verdict = await checkEgressTarget(url, BLOCKING, noDns);
    expect(verdict.allowed).toBe(true);
  });
});

describe('IPv4 special-purpose ranges', () => {
  it.each(['http://198.18.0.1/', 'http://198.19.255.254/', 'http://192.0.0.8/'])('refuses %s', async (url) => {
    expect((await checkEgressTarget(url, BLOCKING, noDns)).allowed).toBe(false);
  });

  it('still allows the neighbours of those ranges', async () => {
    for (const url of ['http://198.20.0.1/', 'http://192.0.1.1/']) {
      expect((await checkEgressTarget(url, BLOCKING, noDns)).allowed).toBe(true);
    }
  });
});
