import type Database from 'better-sqlite3';
import { createAgent, setVisibility } from './agents.js';
import { DEMO_MODEL_ID } from './ai.js';

/**
 * Example agents, written THROUGH the domain functions (never raw inserts),
 * so the seeded database satisfies the same invariants as a live one. They
 * run on the demo model; with PS-04 connected, their owner picks a real one.
 *
 * Idempotent: if any agent exists the seed is skipped entirely.
 */
export function seed(db: Database.Database, owner = 'admin'): void {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM agents').get() as { count: number };
  if (count > 0) {
    console.log(`[seed] database already contains ${count} agents, skipping`);
    return;
  }
  const morning = createAgent(
    db,
    {
      title: 'Morning overview',
      goal: 'What has been left lying in support, purchasing and stock since yesterday? Three sentences, for me.',
      instructions: 'First open tickets whose deadline is at risk, then overdue purchase orders, then products below their reorder point. No list without a number.',
      model_id: DEMO_MODEL_ID,
      tools: [],
      run_budget_cents: 50,
      default_schedule: { kind: 'cron', cron: 'CRON_TZ=Europe/Vienna 30 7 * * 1-5' },
    },
    owner,
  );
  setVisibility(db, morning.agent.id, 'published', owner, 'manage');
  createAgent(
    db,
    {
      title: 'Overdue invoices',
      goal: 'On the 5th of every month: summarize the overdue invoices by customer, with the amount and the days past due.',
      instructions: '',
      model_id: DEMO_MODEL_ID,
      tools: [],
      run_budget_cents: 100,
      default_schedule: { kind: 'cron', cron: 'CRON_TZ=Europe/Vienna 0 8 5 * *' },
    },
    owner,
  );
}

// CLI entry: npm run seed
const { pathToFileURL } = await import('node:url');
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { openDb } = await import('./db.js');
  const { configFromEnv } = await import('./config.js');
  const config = configFromEnv();
  const db = openDb(config.databasePath);
  seed(db, config.auth.username);
  db.close();
  console.log(`[seed] done — database at ${config.databasePath}`);
}
