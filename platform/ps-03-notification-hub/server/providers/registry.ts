import { consoleProvider } from './console.js';
import { resendProvider } from './resend-email.js';
import { webhookProvider } from './webhook.js';
import { slackProvider } from './slack.js';
import { teamsProvider } from './teams.js';
import { discordProvider } from './discord.js';
import { twilioSmsProvider, type TwilioConfig } from './twilio-sms.js';
import { smtpProvider, type SmtpConfig } from './smtp-email.js';
import { providerFetch, type FetchLike, type ProviderResolver } from './index.js';
import type { EgressPolicy, ResolveHost } from '../egress.js';
import { withRetry } from '../retry-fetch.js';

/**
 * Build the provider resolver from configuration. The key behaviour is
 * graceful degradation: a channel whose real provider is not configured
 * (e.g. an email channel with no RESEND_API_KEY, or a slack channel with no
 * webhook url) falls back to the console no-op provider, so a send still
 * succeeds without any external call.
 */
export function buildResolver(opts: {
  resendApiKey?: string | null;
  /** The stack's sender (MAIL_FROM), where a channel names none of its own. */
  mailFrom?: string | null;
  smtp?: SmtpConfig | null;
  twilio?: TwilioConfig | null;
  fetchImpl?: FetchLike;
  /** The policy every send's connection is pinned under (see `egressFetch`). */
  egress?: EgressPolicy;
  resolveHost?: ResolveHost;
}): ProviderResolver {
  const fetchImpl = opts.fetchImpl ?? withRetry(providerFetch(opts.egress, opts.resolveHost));
  // An email channel goes out through the stack's mail transport, whichever
  // vendor name the channel was created with: the company's own server when
  // SMTP_HOST is set, else Resend, else nowhere. The seeded channel says
  // resend-email in every database already running; switching a stack to
  // its own mail server is then one setting, not a database edit.
  const mail = opts.smtp ? smtpProvider(opts.smtp) : opts.resendApiKey ? resendProvider(opts.resendApiKey, fetchImpl, opts.mailFrom ?? undefined) : consoleProvider;
  const hasUrl = (config: Record<string, unknown>): boolean =>
    typeof config.url === 'string' && config.url.length > 0;

  return (channel) => {
    switch (channel.provider) {
      case 'resend-email':
      case 'smtp-email':
        return mail;
      case 'webhook':
        return webhookProvider(fetchImpl);
      case 'twilio-sms':
        return opts.twilio ? twilioSmsProvider(opts.twilio, fetchImpl) : consoleProvider;
      case 'slack':
        return hasUrl(channel.config) ? slackProvider(fetchImpl) : consoleProvider;
      case 'teams':
        return hasUrl(channel.config) ? teamsProvider(fetchImpl) : consoleProvider;
      case 'discord':
        return hasUrl(channel.config) ? discordProvider(fetchImpl) : consoleProvider;
      case 'console':
      default:
        return consoleProvider;
    }
  };
}
