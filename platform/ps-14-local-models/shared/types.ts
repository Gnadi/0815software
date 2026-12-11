/** Shared shapes of PS-14's API. */

export type Tier = 'small' | 'medium' | 'large';

/** Only licences that let any customer run the weights for any purpose without asking anyone. */
export type Licence = 'Apache-2.0' | 'MIT';

export interface CatalogEntry {
  /** Our id, stable across engine renames: "gemma4-e4b". */
  id: string;
  /** What the engine calls it: "gemma4:e4b". */
  engine_model: string;
  label: string;
  licence: Licence;
  licence_url: string;
  tier: Tier;
  /**
   * The engine's digest of the exact weights we measured. A tag can be pushed
   * again upstream; a download whose digest differs is refused and removed.
   */
  digest: string;
  /** Download size in MB (what the disk needs). */
  size_mb: number;
  /** Resident memory while loaded with `context_tokens`, measured — not the file size. */
  ram_mb: number;
  /** The context window PS-14 always loads it with. */
  context_tokens: number;
  /** Whether the engine is told to think first. Off for every entry today (see catalog.ts). */
  think: boolean;
  supports_tools: boolean;
  supports_vision: boolean;
  /** What the evaluation measured on the reference server (docs/LOCAL-AI.md). */
  measured: { score_percent: number; seconds_for_suite: number; reference: string };
  note: string;
}

export type ModelState = 'missing' | 'downloading' | 'ready' | 'wrong_digest' | 'failed';

export interface ModelView extends CatalogEntry {
  state: ModelState;
  /** Why it is `failed` or `wrong_digest`. */
  problem: string | null;
  /** More memory than this server gives the engine: it is never loaded. */
  too_big: boolean;
  loaded: boolean;
  default: boolean;
}

export type Priority = 'interactive' | 'background';

export interface QueueSnapshot {
  running: number;
  waiting: { interactive: number; background: number };
  parallel: number;
}

export interface Status {
  engine: { reachable: boolean; version: string | null; problem: string | null };
  memory_mb: number;
  /** Whether the deployment gave the engine a GPU (LOCAL_MODELS_GPU) — the engine's own report is not reliable. */
  gpu: boolean;
  default_model: string | null;
  loaded: { id: string | null; engine_model: string }[];
  queue: QueueSnapshot;
  /** Output tokens per second over the last successful calls, per model — derived from the call log. */
  speed: { model: string; tokens_per_second: number; calls: number }[];
}

export interface FieldError {
  field: string;
  message: string;
}
