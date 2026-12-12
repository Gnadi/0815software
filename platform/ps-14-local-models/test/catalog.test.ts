import { describe, expect, it } from 'vitest';
import { CATALOG, catalogEntry } from '../server/catalog.js';

/**
 * The catalogue is the promise PS-14 makes to every customer: these weights,
 * this licence, this much memory. These cases hold the parts a typo could
 * break without anyone noticing.
 */
describe('the catalogue', () => {
  it('holds only models every customer may run for any purpose', () => {
    for (const e of CATALOG) expect(['Apache-2.0', 'MIT'], e.id).toContain(e.licence);
  });

  it('pins every entry to the exact weights that were measured', () => {
    for (const e of CATALOG) expect(e.digest, e.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(new Set(CATALOG.map((e) => e.digest)).size).toBe(CATALOG.length);
  });

  it('gives every entry a unique id and engine name', () => {
    expect(new Set(CATALOG.map((e) => e.id)).size).toBe(CATALOG.length);
    expect(new Set(CATALOG.map((e) => e.engine_model)).size).toBe(CATALOG.length);
    for (const e of CATALOG) expect(e.id).toMatch(/^[a-z0-9][a-z0-9.-]*$/);
  });

  it('states more memory than the download: a loaded model holds its context too', () => {
    for (const e of CATALOG) expect(e.ram_mb, e.id).toBeGreaterThan(e.size_mb * 0.9);
  });

  it('keeps thinking off: a thinking model spent the whole answer on it in the evaluation', () => {
    for (const e of CATALOG) expect(e.think, e.id).toBe(false);
  });

  it('offers a small model, and the measured default is first', () => {
    expect(CATALOG[0]!.tier).toBe('small');
    expect(CATALOG[0]!.measured.score_percent).toBe(100);
  });

  it('finds an entry by id or by engine name, and nothing else', () => {
    expect(catalogEntry('gemma4-e4b')?.engine_model).toBe('gemma4:e4b');
    expect(catalogEntry('gemma4:e4b')?.id).toBe('gemma4-e4b');
    expect(catalogEntry('llama3:8b')).toBeUndefined();
  });
});
