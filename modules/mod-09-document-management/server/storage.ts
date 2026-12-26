import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';

export interface StoredBlob {
  sha256: string;
  size: number;
  /** Content-addressed file name under the storage directory. */
  storagePath: string;
}

/**
 * Content-addressed blob store. Bytes are written to a file named by their
 * SHA-256 hash, so identical content across documents/versions is stored
 * once and never mutated. Returns the hash, size and stored name.
 *
 * Written beside its name and moved there once it is on the disk: a full disk
 * or a crash halfway used to leave a cut-off file under the right name, which
 * every later upload of the same document then took for the stored one. A file
 * found there is therefore read, and replaced if it is not what its name says.
 */
export function writeBlob(storageDir: string, bytes: Buffer): StoredBlob {
  mkdirSync(storageDir, { recursive: true });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const storagePath = sha256;
  const full = resolve(storageDir, storagePath);
  if (!holds(full, sha256)) {
    const part = `${full}.${process.pid}.part`;
    const fd = openSync(part, 'w');
    try {
      for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done);
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      unlinkSync(part);
      throw err;
    }
    closeSync(fd);
    renameSync(part, full);
  }
  return { sha256, size: bytes.length, storagePath };
}

/** Whether the file is there and its content is what its name says. */
export function holds(path: string, sha256: string): boolean {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex') === sha256;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Absolute path of a stored blob. `storagePath` always comes from the DB. */
export function blobPath(storageDir: string, storagePath: string): string {
  return resolve(storageDir, storagePath);
}
