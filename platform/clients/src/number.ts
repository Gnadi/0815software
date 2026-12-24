import { BaseClient } from './http.js';

export interface NextNumber {
  scope: string;
  value: number;
  period_key: string;
  formatted: string;
}

export interface NextNumberOptions {
  /** The document's own date (YYYY-MM-DD); its year decides the counter. */
  date?: string;
  /** Names the document, so a repeated request gets the number it already has. */
  key?: string;
  /** Highest number the caller has given itself in that year; the counter goes on after it. */
  used_through?: number;
}

export interface Allocation extends NextNumber {
  key: string | null;
  skipped_from: number | null;
  caller: string;
  allocated_at: string;
}

export interface SequenceConfig {
  scope: string;
  format: string;
  period: 'none' | 'year' | 'month' | 'day';
  created_at: string;
}

/** Client for PS-10 Number (default port 4010). */
export class NumberClient extends BaseClient {
  /**
   * Allocate the next gapless number for a scope. Pass a `key` naming the
   * document: asked again after a lost answer, it returns the same number.
   */
  next(scope: string, opts: NextNumberOptions = {}): Promise<NextNumber> {
    return this.apiPost<NextNumber>('/api/next', { scope, ...opts });
  }

  /** What was given out in a scope, newest first. */
  allocations(scope: string, page: { limit?: number; offset?: number } = {}): Promise<{ allocations: Allocation[]; total: number; limit: number; offset: number }> {
    const query = new URLSearchParams(Object.entries(page).map(([k, v]) => [k, String(v)]));
    return this.apiGet(`/api/sequences/${encodeURIComponent(scope)}/allocations?${query}`);
  }

  /** Configure a scope's format and period. */
  configure(scope: string, format: string, period: SequenceConfig['period'] = 'none'): Promise<SequenceConfig> {
    return this.apiPost<SequenceConfig>('/api/sequences', { scope, format, period });
  }

  get(scope: string): Promise<{ config: SequenceConfig | null; current: { scope: string; last_value: number; period_key: string } }> {
    return this.apiGet(`/api/sequences/${encodeURIComponent(scope)}`);
  }
}
