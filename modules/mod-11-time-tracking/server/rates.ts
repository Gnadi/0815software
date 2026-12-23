import type Database from 'better-sqlite3';
import { rateOn, type ProjectRate } from '../shared/rates.js';

/**
 * The dated hourly rates of the projects (table `project_rates`). The rate a
 * project was created with is `projects.rate_cents` and holds until the first
 * dated row — see shared/rates.ts for why a change never reaches back.
 */

/** The rate of an entry `te` of project `p` on its own day, for a query over many entries. */
export const RATE_SQL = `COALESCE(
  (SELECT r.rate_cents FROM project_rates r WHERE r.project_id = p.id AND r.valid_from <= te.entry_date
    ORDER BY r.valid_from DESC, r.id DESC LIMIT 1), p.rate_cents)`;

/** Every project's rates, oldest first. One query, however many projects. */
export function ratesByProject(db: Database.Database, projectId?: number): Map<number, ProjectRate[]> {
  const only = projectId === undefined ? '' : 'WHERE id = ?';
  const args = projectId === undefined ? [] : [projectId];
  const rows = db
    .prepare(
      `SELECT * FROM (SELECT id AS project_id, NULL AS valid_from, rate_cents, NULL AS actor, 0 AS seq FROM projects ${only}
        UNION ALL
        SELECT project_id, valid_from, rate_cents, actor, id FROM project_rates ${only.replace('id', 'project_id')})
       ORDER BY project_id, valid_from IS NOT NULL, valid_from, seq`,
    )
    .all(...args, ...args) as (ProjectRate & { project_id: number })[];
  const out = new Map<number, ProjectRate[]>();
  for (const { project_id, valid_from, rate_cents, actor } of rows) {
    out.set(project_id, [...(out.get(project_id) ?? []), { valid_from, rate_cents, actor }]);
  }
  return out;
}

/**
 * Set the rate from `validFrom` on. While nothing was ever booked there is no
 * past to protect, so the rate simply is the project's from the beginning.
 */
export function setRate(db: Database.Database, projectId: number, rateCents: number, validFrom: string, explicit: boolean, actor: string, now: string): void {
  const rates = ratesByProject(db, projectId).get(projectId) ?? [];
  if (rateOn(rates, validFrom) === rateCents) return;
  const booked = db.prepare('SELECT 1 FROM time_entries WHERE project_id = ? LIMIT 1').get(projectId) !== undefined;
  if (!explicit && !booked && rates.length === 1) {
    db.prepare('UPDATE projects SET rate_cents = ? WHERE id = ?').run(rateCents, projectId);
    return;
  }
  db.prepare('INSERT INTO project_rates (project_id, valid_from, rate_cents, actor, created_at) VALUES (?, ?, ?, ?, ?)').run(projectId, validFrom, rateCents, actor, now);
}
