import { createApp } from './app.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { purgeOldContent } from './retention.js';
import { syncLocalModels, type ModelsContext } from './models.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'AI_ENCRYPTION_KEY', value: process.env.AI_ENCRYPTION_KEY ?? '0'.repeat(64) },
]);
const db = openDb(config.databasePath);

// Example data: always in development, in production only with DEMO_DATA=true.
if (demoDataFromEnv()) seed(db);

let models: ModelsContext | null = null;
const app = createApp({
  db,
  auth: config.auth,
  anthropicApiKey: config.anthropicApiKey,
  anthropicModel: config.anthropicModel,
  openaiApiKey: config.openaiApiKey,
  openaiModel: config.openaiModel,
  geminiApiKey: config.geminiApiKey,
  geminiModel: config.geminiModel,
  ollamaBaseUrl: config.ollamaBaseUrl,
  ollamaModel: config.ollamaModel,
  kimiApiKey: config.kimiApiKey,
  kimiModel: config.kimiModel,
  kimiBaseUrl: config.kimiBaseUrl,
  localModelsUrl: config.localModelsUrl,
  localModelsToken: config.platformServiceToken,
  onModels: (m) => (models = m),
  imageModel: config.imageModel,
  speechModel: config.speechModel,
  embedModel: config.embedModel,
  encryptionKey: config.encryptionKey,
  egress: config.egress,
  providerTimeoutMs: config.providerTimeoutMs,
  hardening: hardeningFromEnv(), logRequests: true,
});

const server = app.listen(config.port, () => {
  console.log(`[ps-04] ai platform API on http://localhost:${config.port}`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-04] WARNING: using default credentials/secret — set real ones in production');
  }
  const enabled = [
    config.anthropicApiKey && 'anthropic',
    config.openaiApiKey && 'openai',
    config.geminiApiKey && 'gemini',
    config.ollamaBaseUrl && 'ollama',
    config.kimiApiKey && 'kimi',
    config.localModelsUrl && 'local (PS-14)',
  ].filter(Boolean);
  console.log(
    enabled.length
      ? `[ps-04] live providers configured: ${enabled.join(', ')} (a request naming only a provider falls back to the mock; an approved model by id never does)`
      : '[ps-04] note: no live provider configured — all inference uses the deterministic mock provider',
  );
  if (!process.env.AI_ENCRYPTION_KEY) console.warn('[ps-04] WARNING: using the all-zero default AI_ENCRYPTION_KEY — set a real one');
});

// What was said to a model goes after its time (server/retention.ts). Often,
// because a caller that keeps its own record has its text here for an hour only.
const purge = () => {
  try {
    purgeOldContent(db, config.retentionDays);
  } catch (err) {
    console.warn('[ps-04] retention purge failed:', err);
  }
};
purge();
setInterval(purge, 600_000).unref();

/**
 * PS-14's models are approved as they are installed — at start, and every
 * five minutes after, because a download of several gigabytes ends long
 * after both services started. A PS-14 that is not up yet is asked again.
 */
if (config.localModelsUrl) {
  const sync = () =>
    void syncLocalModels(models!)
      .then((added) => added && console.log(`[ps-04] approved ${added} local model(s) from PS-14`))
      .catch((err: Error) => console.warn(`[ps-04] local models not reachable yet: ${err.message}`));
  sync();
  setInterval(sync, 300_000).unref();
}
stopCleanly(server, db);
