import { describe, expect, it } from 'vitest';
import { countRequest, MAX_ROUTE_LABELS, renderMetrics } from '../server/telemetry.js';

/**
 * The request counters live for the life of the process, one per route label.
 * Every path a client can invent must not become a counter of its own.
 */

const labels = (text: string): string[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('http_requests_total{'))
    .map((line) => /path="([^"]*)"/.exec(line)![1]!);

describe('request counter labels', () => {
  it('collapses dashed UUIDs like other ids', () => {
    countRequest('/api/things/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b/items', 200);
    countRequest('/api/things/AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE/items', 200);
    const text = renderMetrics('t', []);
    expect(text).toContain('path="/api/things/:id/items",status="200"} 2');
  });

  it('folds labels past the cap into "other" instead of growing without bound', () => {
    for (let i = 0; i < MAX_ROUTE_LABELS + 50; i++) countRequest(`/api/probe/key-${i}`, 404);
    const seen = labels(renderMetrics('t', []));
    expect(seen.length).toBeLessThanOrEqual(MAX_ROUTE_LABELS + 1);
    expect(seen).toContain('other');
    expect(seen).not.toContain(`/api/probe/key-${MAX_ROUTE_LABELS + 49}`);
  });
});
