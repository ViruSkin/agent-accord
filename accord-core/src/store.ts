// Participant's own state on disk: whole files are replaced atomically and are readable by the owner only.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Replace a file so that after a crash it holds either the old content or the new one, never a part: a temporary file, fsync,
 * rename. Mode 0600: a participant's state contains private data.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    const b = typeof data === 'string' ? Buffer.from(data) : data;
    for (let off = 0; off < b.length;) off += writeSync(fd, b, off);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
}
export const writeJson = (path: string, value: unknown): void => writeFileAtomic(path, JSON.stringify(value, null, 2) + '\n');

/** Read a JSON state file; no file — the initial value. A damaged file is an error: silently starting anew would lose state. */
export function readJson<T>(path: string, initial: T): T {
  if (!existsSync(path)) return initial;
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch (e) { throw new Error(`${path} is damaged: ${(e as Error).message}`); }
}
