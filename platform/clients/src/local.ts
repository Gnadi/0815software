import { BaseClient } from './http.js';

/** One entry of PS-14's catalogue with its state on this server. */
export interface LocalModel {
  id: string;
  engine_model: string;
  label: string;
  licence: 'Apache-2.0' | 'MIT';
  tier: 'small' | 'medium' | 'large';
  ram_mb: number;
  size_mb: number;
  context_tokens: number;
  supports_tools: boolean;
  state: 'missing' | 'downloading' | 'ready' | 'wrong_digest' | 'failed';
  problem: string | null;
  too_big: boolean;
  loaded: boolean;
  default: boolean;
  /** 0..1 while downloading. */
  progress: number | null;
}

export interface LocalModelsStatus {
  engine: { reachable: boolean; version: string | null; problem: string | null };
  memory_mb: number;
  gpu: boolean;
  default_model: string | null;
  loaded: { id: string | null; engine_model: string }[];
  queue: { running: number; waiting: { interactive: number; background: number }; parallel: number };
  speed: { model: string; tokens_per_second: number; calls: number }[];
}

/**
 * Client for PS-14 Local Models (default port 4014), for PS-04 (scope
 * `chat`). Modules never call PS-14: they ask PS-04, which keeps the budget
 * and the log, and PS-04 asks PS-14.
 */
export class LocalModelsClient extends BaseClient {
  models(): Promise<{ models: LocalModel[] }> {
    return this.apiGet('/api/models');
  }

  status(): Promise<LocalModelsStatus> {
    return this.apiGet('/api/status');
  }
}
