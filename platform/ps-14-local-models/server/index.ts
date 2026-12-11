import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { ollamaEngine } from './engine.js';
import { pruneCalls } from './chat.js';
import { CATALOG } from './catalog.js';
import type { Models } from './models.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
]);
const db = openDb(config.databasePath);
const engine = ollamaEngine(config.engineUrl, { timeoutMs: config.engineTimeoutMs });

let models: Models | null = null;
const app = createApp({
  db,
  auth: config.auth,
  engine,
  hardening: hardeningFromEnv(),
  logRequests: true,
  memoryMb: config.memoryMb,
  gpu: config.gpu,
  defaultModel: config.defaultModel,
  keepAliveMinutes: config.keepAliveMinutes,
  parallel: config.parallel,
  maxWaiting: config.maxWaiting,
  maxWaitingPerCaller: config.maxWaitingPerCaller,
  onModels: (m) => (models = m),
});

// A default model too big for the engine would be refused at every call;
// say so now, while someone reads the start-up log, not at the first question.
const chosen = CATALOG.find((e) => e.id === config.defaultModel);
if (chosen && chosen.ram_mb > config.memoryMb) {
  throw new Error(`LOCAL_MODEL ${chosen.id} needs ${chosen.ram_mb} MB; LOCAL_MODELS_MEMORY_MB gives the engine ${config.memoryMb} MB — choose a smaller model or raise both`);
}

/**
 * Bring the default model up: download it when allowed and missing, then load
 * it. The engine may still be starting, so this retries every half minute
 * until the model is loaded — a stack must not need a second start because
 * PS-14 was quicker than its engine.
 */
async function prepare(): Promise<void> {
  if (!models || !config.defaultModel) return;
  const id = config.defaultModel;
  for (;;) {
    try {
      const view = (await models.list()).find((m) => m.id === id)!;
      if (view.state === 'ready') {
        await models.warm();
        console.log(`[ps-14] ${id} is loaded`);
        return;
      }
      if (view.state === 'downloading') {
        // wait for it
      } else if (config.autoInstall && (view.state === 'missing' || view.state === 'failed')) {
        models.install(id, 'environment');
        console.log(`[ps-14] downloading ${id} (${view.size_mb} MB)`);
      } else {
        console.warn(`[ps-14] ${id} is ${view.state}${view.problem ? ` — ${view.problem}` : ''}; install it in the admin or set LOCAL_MODELS_AUTO_INSTALL=true`);
        return;
      }
    } catch (err) {
      console.warn(`[ps-14] engine not ready yet: ${(err as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

const prune = () => {
  try {
    pruneCalls(db, config.retentionDays, Date.now());
  } catch (err) {
    console.error('[ps-14] prune failed', err);
  }
};
prune();
setInterval(prune, 3_600_000).unref();

app.listen(config.port, () => {
  console.log(`[ps-14] local models API on http://localhost:${config.port} (engine ${config.engineUrl}, ${config.memoryMb} MB)`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-14] WARNING: using default credentials/secret — set real ones in production');
  }
  void prepare();
});
