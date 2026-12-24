import { egressFetch, OPEN_EGRESS, type EgressPolicy, type ResolveHost } from '../egress.js';
import type { ChannelType } from '../../shared/types.js';

/** What a provider is handed to actually deliver. */
export interface OutboundMessage {
  /** The message's own id: a provider that takes an idempotency key delivers it once, however often it is asked. */
  id?: number;
  channelType: ChannelType;
  to: string;
  subject: string | null;
  body: string;
  /** The body is the text itself, as every message sent without a template is; a mail template's is HTML. */
  plain?: boolean;
  config: Record<string, unknown>;
}

export interface SendOutcome {
  ok: boolean;
  providerMessageId?: string;
  error?: string;
  /**
   * The provider knows another try gets the same answer (an SMTP 5xx, an
   * address that is not one): the message is dead now instead of after
   * every backoff, and the reason is the one the server gave.
   */
  permanent?: boolean;
}

export interface Provider {
  name: string;
  send(msg: OutboundMessage): Promise<SendOutcome>;
}

/** A minimal, injectable HTTP client so tests never touch the network. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number }>;

/**
 * Redirects are not followed: the egress check vetted `url`, not wherever a
 * 302 points next. A 3xx counts as a failed send. The timeout matches web push
 * (`webpush.ts`): a provider that never answers must not hold the send open.
 * The connection is pinned to an address the policy approved, so a chat
 * webhook's DNS cannot answer public for the check and private for the send.
 */
export function providerFetch(egress: EgressPolicy = OPEN_EGRESS, resolveHost?: ResolveHost): FetchLike {
  const send = egressFetch(egress, resolveHost);
  return async (url, init) => {
    const res = await send(url, { ...init, signal: AbortSignal.timeout(10_000) });
    return { ok: res.ok, status: res.status };
  };
}

export const defaultFetch: FetchLike = providerFetch();

/** Resolves the concrete provider for a channel. */
export type ProviderResolver = (channel: { provider: string; config: Record<string, unknown> }) => Provider;
