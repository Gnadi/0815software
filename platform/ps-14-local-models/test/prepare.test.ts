import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CATALOG } from '../server/catalog.js';
import { openDb } from '../server/db.js';
import type { Engine } from '../server/engine.js';
import { Models } from '../server/models.js';
import { prepareDefault } from '../server/prepare.js';

/** LOCAL_MODELS_AUTO_INSTALL: brings the default model up, and does not download for ever. */
const ENTRY = CATALOG[0]!;
let db: Database.Database;
let pulls: number;
let digest: string;
let failing: boolean;
let held: { name: string; digest: string; size: number }[];

const engine = {
  installed: async () => held,
  loaded: async () => [],
  pull: async (name: string) => {
    pulls += 1;
    if (failing) throw new Error('no space left on device');
    held = [{ name, digest, size: 1 }];
  },
  remove: async () => void (held = []),
  load: async () => undefined,
} as unknown as Engine;

const start = () => new Models({ db, engine, memoryMb: 1_000_000, defaultModel: ENTRY.id, keepAliveMinutes: 5, now: Date.now });

/** Runs until it is done or has waited `most` times; answers what it waited. */
async function run(models: Models, most = 40): Promise<number[]> {
  const waits: number[] = [];
  await prepareDefault(models, ENTRY.id, true, async (ms) => {
    waits.push(ms);
    await new Promise((r) => setTimeout(r, 0));
    if (waits.length >= most) await new Promise(() => undefined);
  });
  return waits;
}

beforeEach(() => {
  db = openDb(':memory:');
  pulls = 0;
  digest = ENTRY.digest;
  failing = false;
  held = [];
});

describe('the default model at start-up', () => {
  it('is downloaded once and loaded', async () => {
    await run(start());
    expect(pulls).toBe(1);
  });

  it('is not fetched again when the tag now holds other weights — not after a restart either', async () => {
    digest = `sha256:${'f'.repeat(64)}`;
    await run(start());
    expect(pulls).toBe(1);
    await run(start());
    expect(pulls).toBe(1);
    expect(held).toEqual([]);
    // An admin may still ask for it, and once the right one came it counts.
    digest = ENTRY.digest;
    const models = start();
    models.install(ENTRY.id, 'admin');
    await new Promise((r) => setTimeout(r, 5));
    expect(models.gotOtherWeights(ENTRY.id)).toBe(false);
  });

  it('is tried again ever later when the download fails', async () => {
    failing = true;
    const waits: number[] = [];
    const models = start();
    await new Promise<void>((done) => {
      void prepareDefault(models, ENTRY.id, true, async (ms) => {
        waits.push(ms);
        await new Promise((r) => setTimeout(r, 0));
        if (waits.length === 30) {
          done();
          await new Promise(() => undefined);
        }
      });
    });
    const retries = waits.filter((ms) => ms !== 30_000);
    expect(retries.slice(0, 4)).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(Math.max(...retries)).toBe(6 * 3_600_000);
  });
});
