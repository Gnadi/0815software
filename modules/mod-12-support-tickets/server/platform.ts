import { AiClient, AuditClient, ServiceError, FilesClient, IntegrationClient, NotificationClient, type MailFetchResult, type MailboxProbeResult } from '@0815software/platform-clients';
import { t } from './language.js';

/**
 * Optional integration with the Platform Services. Every hook is best-effort
 * and degrades to a no-op when the corresponding service URL is not set, so
 * mod-12 keeps working standalone.
 *
 * Wired here:
 *   - PS-03 Notification Hub — acknowledge a new ticket; and, when switched
 *     on in the settings, mail public replies and the rating invitation
 *   - PS-07 Audit Log        — record ticket lifecycle events
 *   - PS-04 AI Platform      — draft a suggested agent reply from the thread
 *   - PS-06 File Storage     — a copy of every attachment (the module keeps
 *     and serves its own either way)
 *   - PS-05 Integration Hub  — read a mailbox (server/mailbox.ts)
 */

export interface PlatformConfig {
  notificationUrl?: string;
  auditUrl?: string;
  aiUrl?: string;
  filesUrl?: string;
  integrationUrl?: string;
  serviceToken?: string;
  ackChannel?: string;
}

export interface TicketCreatedInfo {
  ref: string;
  subject: string;
  requesterName: string;
  requesterEmail: string;
  /** The requester's status page, when the public address is known. */
  statusUrl?: string;
}

export interface SuggestReplyInfo {
  ref: string;
  subject: string;
  thread: string;
  /** The agent asking, for PS-04's call log. */
  actor?: string;
}

export interface RequesterMail {
  to: string;
  subject: string;
  body: string;
  /** PS-03 deduplicates on it: a retried request mails once. */
  idempotencyKey: string;
}

export interface AttachmentCopy {
  ref: string;
  id: number;
  filename: string;
  contentType: string;
  bytes: Buffer;
}

/** The PS-05 calls the mailbox poller makes — present only with INTEGRATION_URL. */
export interface MailboxApi {
  connections(): Promise<{ id: number; name: string; account: string | null; status: string }[]>;
  probe(connectionId: number): Promise<MailboxProbeResult>;
  fetch(connectionId: number, limit: number): Promise<MailFetchResult>;
  ack(connectionId: number, uidvalidity: number, uids: number[]): Promise<number>;
}

export interface PlatformHooks {
  ticketCreated(info: TicketCreatedInfo): Promise<void>;
  /** A change to the MCP settings or keys (server/mcp.ts) or to the agent roster — recorded on the audit trail (PS-07). */
  mcpEvent?(info: { actor: string; action: string; resource: string; metadata?: Record<string, unknown> }): Promise<void>;
  suggestReply(info: SuggestReplyInfo): Promise<string | null>;
  /** True when PS-03 is wired — the settings screen says so. */
  notificationConfigured?: boolean;
  mailRequester?(mail: RequesterMail): Promise<void>;
  attachmentStored?(copy: AttachmentCopy): Promise<void>;
  /** Delete the copy PS-06 keeps under this key (attachmentKey); settles too when there is none. Throws when it is not sure. */
  attachmentRemoved?(key: string): Promise<void>;
  mailbox?: MailboxApi;
}

export const noopPlatform: PlatformHooks = {
  async ticketCreated() {
    /* standalone */
  },
  async suggestReply() {
    return null;
  },
};

/** An ordinary bucket: an erasure has to be able to delete from it. */
const BUCKET = 'mod-12-attachments';

/** Where in the bucket a file's copy lies. */
export const attachmentKey = (ref: string, id: number, filename: string): string => `${ref}/${id}-${filename}`;

/**
 * How long PS-05 gets to read the mailbox. It allows the mail server up to
 * MAIL_TIMEOUT_SECONDS (30) for every step and carries up to 25 MB; the usual
 * ten seconds gave up on a slow batch, which then came back unread every time.
 */
export const MAIL_READ_TIMEOUT_MS = 10 * 60_000;

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const notify = cfg.notificationUrl
    ? new NotificationClient({ baseUrl: cfg.notificationUrl, serviceToken: cfg.serviceToken })
    : null;
  const audit = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  const ai = cfg.aiUrl ? new AiClient({ baseUrl: cfg.aiUrl, serviceToken: cfg.serviceToken }) : null;
  const files = cfg.filesUrl ? new FilesClient({ baseUrl: cfg.filesUrl, serviceToken: cfg.serviceToken }) : null;
  // The mailbox is read as a machine: PS-05 opens its mail routes to the
  // service token, and to nothing less.
  const integration = cfg.integrationUrl && cfg.serviceToken ? new IntegrationClient({ baseUrl: cfg.integrationUrl, serviceToken: cfg.serviceToken }) : null;
  const mailReader = integration && new IntegrationClient({ baseUrl: cfg.integrationUrl!, serviceToken: cfg.serviceToken, timeoutMs: MAIL_READ_TIMEOUT_MS });
  if (!notify && !audit && !ai && !files && !integration) return noopPlatform;

  const channel = cfg.ackChannel ?? 'transactional-email';
  let bucketReady = false;

  return {
    notificationConfigured: notify !== null,

    async mcpEvent(info: { actor: string; action: string; resource: string; metadata?: Record<string, unknown> }): Promise<void> {
      if (!audit) return;
      try {
        await audit.record(info);
      } catch (err) {
        console.warn('[mod-12] audit failed:', err);
      }
    },
    async ticketCreated(info: TicketCreatedInfo): Promise<void> {
      const tasks: Promise<unknown>[] = [];
      if (notify && info.requesterEmail) {
        tasks.push(
          notify.send({
            channel,
            to: info.requesterEmail,
            subject: t('We received your request [{ref}]', { ref: info.ref }),
            body: [
              t('Hi {name},', { name: info.requesterName }),
              t('your request "{subject}" is logged as {ref}. We\'ll be in touch.', { subject: info.subject, ref: info.ref }),
              info.statusUrl ? t('Follow it here: {url}', { url: info.statusUrl }) : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            idempotency_key: `mod-12:ack:${info.ref}`,
          }),
        );
      }
      if (audit) {
        tasks.push(
          // Not whom: the trail cannot forget, and the ticket says it as long as it may.
          audit.record({ actor: 'requester', action: 'ticket.created', resource: `ticket:${info.ref}` }),
        );
      }
      const results = await Promise.allSettled(tasks);
      for (const r of results) if (r.status === 'rejected') console.warn('[mod-12] platform hook failed:', r.reason);
    },

    async suggestReply(info: SuggestReplyInfo): Promise<string | null> {
      if (!ai) return null;
      const messages = [
        { role: 'system' as const, content: 'You are a helpful support agent. Draft a concise, friendly reply to the customer thread, in the language the customer wrote in. Use only facts from the thread; never invent a fix, a date or a promise.' },
        { role: 'user' as const, content: `Ticket ${info.ref}\nSubject: ${info.subject}\n\nThread:\n${info.thread}` },
      ];
      // The small class first: the admin's approved models, those on this
      // server first, so a draft costs nothing and the thread — names, email
      // addresses, what the customer wrote — need not leave the house. Only a
      // PS-04 with no class set up (or too old to have classes) gets the
      // former call — flagged all the same, so that it answers from the demo
      // or the company's own Ollama and never from a vendor nobody approved.
      // The draft stays with the ticket; PS-04 need not keep the thread.
      if (await hasSmallClass(ai)) {
        const result = await ai.chatWithModel({ tier: 'small', messages, personal_data: true, keep_content: false, priority: 'interactive', max_tokens: 800, actor: info.actor });
        // A model that declined has no draft; one cut off at its limit has a part, and shows it.
        if (result.stop_reason === 'refused') return null;
        return result.stop_reason === 'length' ? `${result.text} […]` : result.text;
      }
      const result = await ai.chat({ messages, personal_data: true, keep_content: false });
      return result.text ?? null;
    },

    ...(notify
      ? {
          async mailRequester(mail: RequesterMail): Promise<void> {
            await notify.send({ channel, to: mail.to, subject: mail.subject, body: mail.body, idempotency_key: mail.idempotencyKey });
          },
        }
      : {}),

    ...(files
      ? {
          async attachmentStored(copy: AttachmentCopy): Promise<void> {
            if (!bucketReady) {
              // An existing bucket answers 409 — that is the point reached.
              await files.createBucket(BUCKET).catch(() => undefined);
              bucketReady = true;
            }
            await files.put(BUCKET, attachmentKey(copy.ref, copy.id, copy.filename), copy.bytes, { content_type: copy.contentType, metadata: { ticket: copy.ref } });
          },
          async attachmentRemoved(key: string): Promise<void> {
            try {
              await files.remove(BUCKET, key);
            } catch (err) {
              // No such file, or no bucket at all: nothing was ever copied.
              if (!(err instanceof ServiceError && err.status === 404)) throw err;
            }
          },
        }
      : {}),

    ...(integration && mailReader
      ? {
          mailbox: {
            async connections() {
              const { connections } = await integration.listMailboxes();
              return connections.map((c) => ({ id: c.id, name: c.name, account: c.external_account, status: c.status }));
            },
            probe: (id: number) => mailReader.probeMailbox(id),
            fetch: (id: number, limit: number) => mailReader.fetchMail(id, { limit }),
            async ack(id: number, uidvalidity: number, uids: number[]) {
              return (await mailReader.ackMail(id, uidvalidity, uids)).acknowledged;
            },
          },
        }
      : {}),
  };
}

/** Whether PS-04 has a model in the small class; a PS-04 without classes (404) has none. */
async function hasSmallClass(ai: AiClient): Promise<boolean> {
  try {
    const { tiers } = await ai.tiers();
    return tiers.some((t) => t.tier === 'small' && t.models.length > 0);
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return false;
    throw err;
  }
}
