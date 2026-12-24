/**
 * What the workflows run is what somebody read. A tag can be moved: whoever
 * takes over an action's repository, or the scanner's, would run their code in
 * the job that publishes the images every customer pulls. So everything foreign
 * is named by its content, and the one job that may write to the registry runs
 * nothing foreign at all. Dependabot keeps the actions current; the scanner's
 * digest is raised by hand, together with its version.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const workflows = readdirSync(DIR).filter((f) => f.endsWith('.yml'));
const read = (file: string) => readFileSync(`${DIR}${file}`, 'utf8');

/** A workflow's jobs: name → text. */
function jobsOf(text: string): Record<string, string> {
  const jobs = text.slice(text.indexOf('\njobs:\n') + 7);
  const starts = [...jobs.matchAll(/^ {2}([\w-]+):$/gm)];
  return Object.fromEntries(starts.map((m, i) => [m[1]!, jobs.slice(m.index, starts[i + 1]?.index)]));
}

describe('the workflows', () => {
  it.each(workflows)('%s names every action by commit, with the version beside it', (file) => {
    const used = [...read(file).matchAll(/uses:\s*(.+)$/gm)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    for (const action of used) expect(action).toMatch(/^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('scans with a pinned scanner that sees the image as a file, not the Docker socket', () => {
    const scanning = workflows.filter((f) => read(f).includes('aquasec/trivy'));
    expect(scanning.sort()).toEqual(['images.yml', 'security.yml', 'stack.yml']);
    const digests = scanning.map((f) => /aquasec\/trivy:[\d.]+@sha256:[0-9a-f]{64}$/m.exec(read(f))?.[0]);
    expect(digests[0]).toBeDefined();
    expect(new Set(digests).size).toBe(1);
    for (const file of workflows) expect(read(file), file).not.toContain('docker.sock');
  });

  it('gives the right to publish images to one job, which runs nothing it did not get from Docker or us', () => {
    const jobs = jobsOf(read('images.yml'));
    expect(Object.keys(jobs)).toEqual(['plan', 'stack-test', 'build', 'push', 'release']);
    expect(Object.entries(jobs).filter(([, text]) => text.includes('packages: write')).map(([name]) => name)).toEqual(['push']);
    expect(jobs.push).not.toMatch(/docker (run|build)|npm |TRIVY/);
    // …and only what was built, scanned and tested before.
    expect(jobs.push).toContain('needs: [plan, build]');
    expect(jobs.build).toContain('needs: [plan, stack-test]');
  });
});
