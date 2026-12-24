/**
 * provision.mjs carries its own copy of PS-14's catalogue (it runs without the
 * service's TypeScript). Held to the catalogue here: a model added to PS-14
 * and not here could not be provisioned, and a changed memory figure here but
 * not there would size the engine for a model PS-14 then refuses to load.
 */
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../../platform/ps-14-local-models/server/catalog.js';
import { engineMemoryMb, LOCAL_MODELS } from '../local-models.mjs';

describe('the local model list', () => {
  it('is PS-14\'s catalogue, entry for entry', () => {
    expect(LOCAL_MODELS).toEqual(CATALOG.map((m) => ({ id: m.id, tier: m.tier, ramMb: m.ram_mb, sizeMb: m.size_mb, engineModel: m.engine_model, digest: m.digest, licence: m.licence, licenceUrl: m.licence_url })));
  });

  it('gives the engine room for every model it may be asked to hold', () => {
    for (const m of CATALOG) expect(engineMemoryMb(m.id)).toBeGreaterThan(m.ram_mb);
    expect(() => engineMemoryMb('llama3')).toThrow(/unknown local model/);
  });
});
