import { createApp } from './app.js';
import { assertProductionConfig } from './guard.js';
import { hardeningFromEnv } from './hardening.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { ollamaEngine } from './engine.js';
import { pruneCalls } from './chat.js';
import { CATALOG } from './catalog.js';
import type { Models } from './models.js';
import { prepareDefault } from './prepare.js';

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

const prune = () => {
  try {
    pruneCalls(db, config.retentionDays, Date.now());
  } catch (err) {
    console.error('[ps-14] prune failed', err);
  }
};
prune();
setInterval(prune, 3_600_000).unref();

const server = app.listen(config.port, () => {
  console.log(`[ps-14] local models API on http://localhost:${config.port} (engine ${config.engineUrl}, ${config.memoryMb} MB)`);
  if (config.auth.secret === 'dev-secret-change-me' || config.auth.password === 'change-me') {
    console.warn('[ps-14] WARNING: using default credentials/secret — set real ones in production');
  }
  if (models && config.defaultModel) void prepareDefault(models, config.defaultModel, config.autoInstall);
});
stopCleanly(server, db);
