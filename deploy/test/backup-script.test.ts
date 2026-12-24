/**
 * backup.sh, written into every stack on release images: the host's only
 * backup tool, Docker and nothing else. Run here against a stand-in `docker`
 * that records its arguments, to pin what the job container gets: the socket,
 * the stack at its own path, every folder target from backup.env via --mount
 * (which refuses a missing source, so an unmounted NAS is not papered over),
 * and the setup image of the stack's own release.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs, planStack, writeStack } from '../provision.mjs';

let base = '';
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'backup-script-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function stack(extra: string[] = []) {
  const dir = join(base, 'stack');
  const args = ['--customer', 'b', '--domain', 'b.example.com', '--modules', 'mod-03-inventory-management', '--out', dir, ...extra];
  writeStack(planStack(parseArgs(args)), dir);
  return dir;
}

/** Run backup.sh with a `docker` that only writes down how it was called. */
function runScript(dir: string, args: string[]) {
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(base, 'docker.args');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${JSON.stringify(log)}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const res = spawnSync('sh', [join(dir, 'backup.sh'), ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(base, 'home') }, encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  return readFileSync(log, 'utf8').trim().split('\n');
}

/** Every call, for a script that makes more than one. */
function runCalls(dir: string, args: string[]) {
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(base, 'docker.calls');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\ncase "$*" in *" setup "*) sed -i "s#^BACKUP_TARGETS=.*#BACKUP_TARGETS=/mnt/nas/0815#" ${JSON.stringify(join(dir, 'backup.env'))};; esac\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const res = spawnSync('sh', [join(dir, 'backup.sh'), ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(base, 'home') }, encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  return readFileSync(log, 'utf8').trim().split('\n');
}

describe('backup.sh', () => {
  it('tests a new target in a container that sees it, not in the one that asked for it', () => {
    // The folder named during setup was no mount of that container: the check
    // always said "does not exist. Is the NAS mounted?" to an admin who had mounted it.
    const calls = runCalls(stack(['--image-version', '1.2.0']), ['setup']);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/ backup setup \S+ --no-check$/);
    expect(calls[0]).not.toContain('/mnt/nas');
    expect(calls[1]).toMatch(/src=\/mnt\/nas\/0815,dst=\/mnt\/nas\/0815 .* backup check \S+$/);
  });

  it('shows the job the host keys this host trusts: sftp refuses an unknown server', () => {
    const dir = stack(['--image-version', '1.2.0']);
    expect(runScript(dir, []).filter((a) => a.includes('known_hosts'))).toEqual([]);
    mkdirSync(join(base, 'home', '.ssh'), { recursive: true });
    writeFileSync(join(base, 'home', '.ssh', 'known_hosts'), 'nas.local ssh-ed25519 AAAA\n');
    expect(runScript(dir, [])).toContain(`type=bind,src=${join(base, 'home', '.ssh', 'known_hosts')},dst=/root/.ssh/known_hosts,readonly`);
    const env = join(dir, 'backup.env');
    writeFileSync(env, readFileSync(env, 'utf8').replace(/^BACKUP_SFTP_KNOWN_HOSTS=.*$/m, 'BACKUP_SFTP_KNOWN_HOSTS=/etc/0815/nas_host_key'));
    expect(runScript(dir, [])).toContain('type=bind,src=/etc/0815/nas_host_key,dst=/etc/0815/nas_host_key');
  });

  it('comes only with a stack on release images; one built from the checkout keeps the repository script', () => {
    expect(() => readFileSync(join(stack(), 'backup.sh'))).toThrow();
  });

  it('runs backup.mjs from the release setup image, with the socket and the stack at its own path', () => {
    const dir = stack(['--image-version', '1.2.0']);
    const argv = runScript(dir, []);
    expect(argv.slice(0, 2)).toEqual(['run', '--rm']);
    expect(argv).toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(argv).toContain(`type=bind,src=${dir},dst=${dir}`);
    expect(argv.slice(argv.indexOf('ghcr.io/gnadi/0815software-setup:1.2.0'))).toEqual(['ghcr.io/gnadi/0815software-setup:1.2.0', 'backup', 'run', dir]);
    expect(argv[argv.indexOf('--user') + 1]).toBe('root');
  });

  it('mounts every folder target and key file of backup.env, and nothing remote', () => {
    const dir = stack(['--image-version', '1.2.0']);
    const env = readFileSync(join(dir, 'backup.env'), 'utf8')
      .replace(/^BACKUP_TARGETS=.*$/m, `BACKUP_TARGETS='/mnt/nas/0815 sftp://u@nas/backups file:///srv/copy ${dir}/local'`)
      .replace(/^BACKUP_SFTP_IDENTITY=.*$/m, 'BACKUP_SFTP_IDENTITY=/root/.ssh/backup_ed25519');
    writeFileSync(join(dir, 'backup.env'), env);
    const mounts = runScript(dir, ['restore', '--apply', '--yes']).filter((a) => a.startsWith('type=bind'));
    expect(mounts).toEqual([
      `type=bind,src=${dir},dst=${dir}`,
      'type=bind,src=/mnt/nas/0815,dst=/mnt/nas/0815',
      'type=bind,src=/srv/copy,dst=/srv/copy',
      'type=bind,src=/root/.ssh/backup_ed25519,dst=/root/.ssh/backup_ed25519',
    ]);
  });

  it('passes the command and its options through, and the host registry login when there is one', () => {
    const dir = stack(['--image-version', '1.2.0']);
    mkdirSync(join(base, 'home', '.docker'), { recursive: true });
    writeFileSync(join(base, 'home', '.docker', 'config.json'), '{}');
    const argv = runScript(dir, ['restore', '--apply', '--yes']);
    expect(argv.slice(-5)).toEqual(['backup', 'restore', dir, '--apply', '--yes']);
    expect(argv).toContain(`type=bind,src=${join(base, 'home', '.docker', 'config.json')},dst=/root/.docker/config.json,readonly`);
  });
});
