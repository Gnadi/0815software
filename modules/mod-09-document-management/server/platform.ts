import { AuditClient, FilesClient, SearchClient, ServiceError } from '@0815software/platform-clients';

/**
 * Optional integration with the Platform Services (best-effort, opt-in):
 *   - PS-06 File Storage — mirror each uploaded document version to shared
 *     object storage (the module keeps its own local copy either way)
 *   - PS-07 Audit Log    — record uploads, share links and disposals on the
 *     tamper-evident trail
 *   - PS-09 Search       — index each document's title and text, with its
 *     matter as a facet, for search across modules
 * With no URL configured the module runs standalone; a downstream outage never
 * fails the local operation.
 *
 * Search inside this module never asks PS-09: its own index answers, behind
 * the matter check (docs.ts). PS-09 holds a copy for other consumers, which
 * reach it with the machine token — the same trust as the PS-06 mirror of
 * the bytes themselves — and loses it when the document is deleted.
 */

export interface PlatformConfig {
  /** PS-03 — read by server/people.ts for notifications to people. */
  notificationUrl?: string;
  filesUrl?: string;
  auditUrl?: string;
  searchUrl?: string;
  serviceToken?: string;
  bucket?: string;
}

export interface IndexInfo {
  docId: number;
  matterId: number;
  title: string;
  /** The text read out of the current version. */
  text: string;
}

export interface AuditEntry {
  actor: string;
  action: string;
  resource: string;
  metadata?: Record<string, unknown>;
}

/** What became of each copy outside the module when a document went away. */
export type MirrorOutcome = Record<string, 'removed' | 'failed' | 'not configured'>;

/** The four copying calls reject when the service did not take it; server/mirror.ts tries again. */
export interface PlatformHooks {
  filesConfigured: boolean;
  searchConfigured: boolean;
  /** `retainUntil`: the last day (YYYY-MM-DD) PS-06 lets nobody replace or delete the copy; undefined without a retention class. */
  putVersion(docId: number, version: number, bytes: Buffer, contentType: string, retainUntil?: string): Promise<void>;
  removeVersion(docId: number, version: number): Promise<void>;
  indexDocument(info: IndexInfo): Promise<void>;
  unindexDocument(docId: number): Promise<void>;
  audit(entry: AuditEntry): Promise<void>;
}

const standalone = async (): Promise<void> => {
  /* standalone */
};

export const noopPlatform: PlatformHooks = {
  filesConfigured: false,
  searchConfigured: false,
  putVersion: standalone,
  removeVersion: standalone,
  indexDocument: standalone,
  unindexDocument: standalone,
  audit: standalone,
};

/** PS-09 gets enough text to find a document by, not a second archive. */
const MAX_INDEXED_CHARS = 100_000;

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const files = cfg.filesUrl ? new FilesClient({ baseUrl: cfg.filesUrl, serviceToken: cfg.serviceToken }) : null;
  const auditClient = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  const searchClient = cfg.searchUrl ? new SearchClient({ baseUrl: cfg.searchUrl, serviceToken: cfg.serviceToken }) : null;
  if (!files && !auditClient && !searchClient) return noopPlatform;
  const bucket = cfg.bucket ?? 'documents';
  let bucketReady = false;

  const audit = async (entry: AuditEntry): Promise<void> => {
    if (!auditClient) return;
    try {
      await auditClient.record(entry);
    } catch (err) {
      console.warn('[mod-09] audit failed:', err);
    }
  };

  /** Gone already is what we wanted. */
  const gone = (err: unknown): void => {
    if (!(err instanceof ServiceError && err.status === 404)) throw err;
  };

  return {
    audit,
    filesConfigured: files !== null,
    searchConfigured: searchClient !== null,

    async putVersion(docId, version, bytes, contentType, retainUntil) {
      if (!files) return;
      if (!bucketReady) {
        await files.createBucket(bucket).catch((err) => {
          // A 409 just means the bucket already exists — ignore it.
          if (!(err instanceof ServiceError) || err.status !== 409) throw err;
        });
        bucketReady = true;
      }
      await files.put(bucket, `${docId}/v${version}`, bytes, { content_type: contentType, ...(retainUntil !== undefined && { retain_until: retainUntil }) });
    },

    async removeVersion(docId, version) {
      await files?.remove(bucket, `${docId}/v${version}`).catch(gone);
    },

    async indexDocument(info) {
      await searchClient?.index({
        collection: 'documents',
        id: String(info.docId),
        title: info.title,
        body: info.text.slice(0, MAX_INDEXED_CHARS),
        facets: { matter: String(info.matterId) },
      });
    },

    async unindexDocument(docId) {
      await searchClient?.remove('documents', String(docId)).catch(gone);
    },
  };
}
