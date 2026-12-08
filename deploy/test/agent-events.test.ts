/**
 * The events that can start an agent (MOD-18 shared/events.ts) name audit
 * actions of other modules. Nothing at runtime ties the two together, so a
 * module renaming `ticket.created` would leave agents waiting for an event
 * that never comes, silently. This holds every listed action to a literal in
 * that module's server code, and every listed module id to the registry.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modules } from '../../modules/registry.mjs';
import { EVENT_SOURCES } from '../../modules/mod-18-ai-agents/shared/events.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

function serverText(moduleId: string): string {
  const dir = join(root, 'modules', moduleId, 'server');
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((name) => {
      const path = join(d, name);
      return statSync(path).isDirectory() ? walk(path) : /\.ts$/.test(name) ? [path] : [];
    });
  return walk(dir)
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');
}

describe('events that start agents', () => {
  for (const source of EVENT_SOURCES) {
    it(`${source.id}: is a module of the registry, under the slug MOD-18 uses`, () => {
      const mod = (modules as { id: string }[]).find((m) => m.id === source.id);
      expect(mod, source.id).toBeDefined();
      expect(source.id.replace(/^mod-\d+-/, '')).toBe(source.slug);
    });

    it(`${source.id}: audits every action an agent may wait for`, () => {
      const text = serverText(source.id);
      const missing = source.events.filter((e) => !text.includes(`'${e.action}'`) && !text.includes(`\`${e.action}\``));
      expect(missing.map((e) => e.action)).toEqual([]);
    });
  }
});
