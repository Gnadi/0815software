/**
 * Domains reserved for examples (RFC 2606, RFC 6761): no mail server sends
 * for them, and none accepts mail claiming to come from them. The channel
 * every database was seeded with says notify@example.com, so such a sender
 * gives way to the stack's MAIL_FROM instead of failing every mail.
 */
const RESERVED = /@(?:[^@]*\.)?(example\.(?:com|net|org)|example|invalid|test|localhost)>?\s*$/i;

/** The sender for a mail: the channel's own, unless it is an example address. */
export function senderOf(config: Record<string, unknown>, fallback: string): string {
  const own = typeof config.from === 'string' ? config.from.trim() : '';
  return own && !RESERVED.test(own) ? own : fallback;
}
