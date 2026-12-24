import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Timestamps are stored in UTC and shown in the viewer's own time, by the one
 * file that does it (`src/when.ts`, a copy-in). A screen that cuts the string
 * itself shows every time one or two hours early, and just after midnight the
 * wrong day.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));

const screens = readdirSync(`${root}modules`, { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^mod-\d\d-/.test(d.name))
  .flatMap((d) =>
    (readdirSync(`${root}modules/${d.name}/src`, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && f !== 'when.ts')
      .map((f) => `modules/${d.name}/src/${f}`),
  );

/** `x_at.slice(`, `e.at?.slice(`, `.replace('T', ' ')` — a moment cut by hand. */
const CUT = /(?:_at|\.at)\??\.(?:slice|substring|split)\(|\.replace\('T', ' '\)/;

describe('moments on the screens', () => {
  it('are shown in local time by src/when.ts, never cut from the stored UTC string', () => {
    expect(screens.length).toBeGreaterThan(100);
    const found = screens.flatMap((path) =>
      readFileSync(root + path, 'utf8')
        .split('\n')
        .flatMap((line, i) => (CUT.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(found).toEqual([]);
  });
});
