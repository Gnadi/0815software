/**
 * What provision needs to know of PS-14's model catalogue
 * (platform/ps-14-local-models/server/catalog.ts): which ids exist, how much
 * memory the engine needs to hold each, and the engine's name and digest of
 * each, and its licence — what an offline bundle downloads, checks and names (bundle.mjs). A copy, because this generator
 * runs without the service's TypeScript; `deploy/test/local-models.test.ts`
 * holds it to the catalogue, so an entry added there and forgotten here fails
 * CI instead of being refused by --local-model.
 */
export const LOCAL_MODELS = [
  { id: 'gemma4-e4b', tier: 'small', ramMb: 7500, sizeMb: 6584, engineModel: 'gemma4:e4b', digest: 'sha256:dc35e8d9c6061baa6f0fa870975ab6932e2542b579b13ea0f199fa4bb7300c9c', licence: 'Apache-2.0', licenceUrl: 'https://opensource.googleblog.com/2026/03/gemma-4-expanding-the-gemmaverse-with-apache-20.html' },
  { id: 'qwen3.5-4b', tier: 'small', ramMb: 4300, sizeMb: 3324, engineModel: 'qwen3.5:4b', digest: 'sha256:d8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04', licence: 'Apache-2.0', licenceUrl: 'https://huggingface.co/Qwen/Qwen3.5-4B' },
  { id: 'qwen3.5-9b', tier: 'medium', ramMb: 7000, sizeMb: 6551, engineModel: 'qwen3.5:9b', digest: 'sha256:56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90', licence: 'Apache-2.0', licenceUrl: 'https://huggingface.co/Qwen/Qwen3.5-9B' },
];

/**
 * The engine image, pinned: a model's digest is only measured against the
 * engine that ran it, and a newer engine can quantise or template differently.
 * Raised together with a fresh evaluation (docs/LOCAL-AI.md), never alone.
 */
export const ENGINE_IMAGE = 'ollama/ollama:0.40.21';
export const ENGINE_DIGEST = 'sha256:8079c3b9ed3c128e1eb2f5f59157f5ad895b7050eb8a9fcd4c06f496b282c3fd';

/**
 * The engine container's memory ceiling for a model: what the model held
 * while answering, plus 1 GB for the engine itself and the answer's growth.
 * PS-14 is told the same number (LOCAL_MODELS_MEMORY_MB) and refuses to load
 * what does not fit — a ceiling it did not know about would mean the kernel
 * kills the engine mid-answer instead.
 */
export function engineMemoryMb(modelId) {
  const model = LOCAL_MODELS.find((m) => m.id === modelId);
  if (!model) throw new Error(`unknown local model "${modelId}"`);
  return model.ramMb + 1024;
}
