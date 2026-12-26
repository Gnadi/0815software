/**
 * The entrypoint of every service and module image: hand /data to the `node`
 * user, then become that user and run the command (CMD, or what
 * `docker compose run` names).
 *
 * Why not simply `USER node` in the Dockerfile: the volumes of a stack that ran
 * before this file existed belong to root, and so do the files of a restore
 * that went in as root. A container that starts as `node` could not write its
 * own database then, and only somebody with root on the host could mend it. The
 * few milliseconds as root here are the whole migration, and they are all the
 * three capabilities provision.mjs leaves (CHOWN, SETUID, SETGID) are for: once
 * the user is changed they are gone, and `no-new-privileges` keeps them gone.
 *
 * `docker compose exec` does not pass here. Name the user there:
 * `docker compose exec -u node …` — root without its usual rights can read a
 * database that belongs to `node`, but not write it.
 */
import { lchownSync, lstatSync, readdirSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `node` in the official image. */
const UID = 1000;
const GID = 1000;

/**
 * Give everything below `path` that is not theirs to uid:gid, links themselves
 * and never what they point to. Read before it is handed over: root without
 * DAC_OVERRIDE cannot look into a folder that is private to somebody else — and
 * a folder that is private to `node` already holds nothing root could have put
 * there.
 * @param {(path: string, uid: number, gid: number) => void} [chown]
 */
export function handOver(path, uid, gid, chown = lchownSync) {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    let names = [];
    try {
      names = readdirSync(path);
    } catch (err) {
      if (err.code !== 'EACCES' || stat.uid !== uid) throw err;
    }
    for (const name of names) handOver(join(path, name), uid, gid, chown);
  }
  if (stat.uid !== uid || stat.gid !== gid) chown(path, uid, gid);
}

/** The program a command names, as execve wants it: a path. */
function programOf(name) {
  if (name === 'node') return process.execPath;
  if (name.includes('/')) return name;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      if (lstatSync(join(dir, name))) return join(dir, name);
    } catch {
      // not in this folder
    }
  }
  throw new Error(`run-as-node: ${name} is not in PATH`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv.slice(2);
  if (command.length === 0) throw new Error('run-as-node: no command');
  if (process.getuid() === 0) {
    handOver('/data', UID, GID);
    process.setgroups([GID]);
    process.setgid(GID);
    process.setuid(UID);
    process.env.HOME = '/home/node';
  }
  // Replaces this process, so signals reach the service itself, as they did.
  process.execve(programOf(command[0]), command, process.env);
}
