import type { CatalogEntry } from '../shared/types.js';

/**
 * The only models PS-14 will download or load.
 *
 * An entry gets here when three things are true, and test/catalog.test.ts
 * holds the first two:
 *
 *  1. **The licence lets every customer use it for anything** — Apache 2.0 or
 *     MIT, checked on the model card. Not "open weights" in general: Llama's
 *     licence restricts use and redistribution, and Qwen 2.5 3B is under a
 *     research licence although its siblings are Apache.
 *  2. **The exact weights are pinned** by the engine's digest. A tag can be
 *     pushed again upstream; PS-14 removes a download whose digest differs
 *     instead of running weights nobody measured.
 *  3. **It passed the evaluation** (PS-04 `npm run eval`, docs/LOCAL-AI.md) on
 *     the reference server: 4 vCPU, no GPU, Q4 weights, temperature 0. The
 *     numbers below are from that run, one run each.
 *
 * `ram_mb` is what the engine process held while the model answered with
 * `context_tokens` of context — measured, not the file size: Gemma 4's file
 * is 6.6 GB but it held 7.3 GB, and the engine's own estimate said 0.6 GB.
 * PS-14 refuses to load a model whose `ram_mb` exceeds the engine's memory,
 * because the kernel's answer to an overcommitted container is to kill the
 * engine mid-answer.
 *
 * `think` stays off: Qwen 3.5 thinks unless told not to, and in the
 * evaluation it spent the whole answer length on thinking and returned an
 * empty answer after a minute. The callers want answers, not essays on how
 * to find them.
 */
export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'gemma4-e4b',
    engine_model: 'gemma4:e4b',
    label: 'Gemma 4 E4B',
    licence: 'Apache-2.0',
    licence_url: 'https://opensource.googleblog.com/2026/03/gemma-4-expanding-the-gemmaverse-with-apache-20.html',
    tier: 'small',
    digest: 'sha256:dc35e8d9c6061baa6f0fa870975ab6932e2542b579b13ea0f199fa4bb7300c9c',
    size_mb: 6584,
    ram_mb: 7500,
    context_tokens: 12288,
    think: false,
    supports_tools: true,
    supports_vision: false,
    measured: { score_percent: 100, seconds_for_suite: 405, reference: '4 vCPU, no GPU, 10 tasks' },
    note: 'The default: every task right and the fastest of the models that were. Needs a server with 16 GB.',
  },
  {
    id: 'qwen3.5-4b',
    engine_model: 'qwen3.5:4b',
    label: 'Qwen 3.5 4B',
    licence: 'Apache-2.0',
    licence_url: 'https://huggingface.co/Qwen/Qwen3.5-4B',
    tier: 'small',
    digest: 'sha256:d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04',
    size_mb: 3324,
    ram_mb: 4300,
    context_tokens: 12288,
    think: false,
    supports_tools: true,
    supports_vision: false,
    measured: { score_percent: 96, seconds_for_suite: 577, reference: '4 vCPU, no GPU, 10 tasks' },
    note: 'For servers with 12 GB. Missed a classification and a reference in a draft.',
  },
  {
    id: 'qwen3.5-9b',
    engine_model: 'qwen3.5:9b',
    label: 'Qwen 3.5 9B',
    licence: 'Apache-2.0',
    licence_url: 'https://huggingface.co/Qwen/Qwen3.5-9B',
    tier: 'medium',
    digest: 'sha256:56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90',
    size_mb: 6551,
    ram_mb: 7000,
    context_tokens: 12288,
    think: false,
    supports_tools: true,
    supports_vision: false,
    measured: { score_percent: 100, seconds_for_suite: 1320, reference: '4 vCPU, no GPU, 10 tasks' },
    note: 'Every task right, three times slower than Gemma on a CPU: for runs nobody waits on, such as nightly agents.',
  },
];

export function catalogEntry(idOrEngineName: string): CatalogEntry | undefined {
  return CATALOG.find((e) => e.id === idOrEngineName || e.engine_model === idOrEngineName);
}
