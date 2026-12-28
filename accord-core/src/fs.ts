// File helpers for concept participants: a journal in JSONL and a key file.
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { recordId, type RecordId, type SignedRecord } from './record.ts';
import { SeqTaken, type LogHead, type LogStorage } from './log.ts';
import { writeJson } from './store.ts';
import { fromHex, toHex } from './bytes.ts';
import { generateKeyPair, keyPairFromSeed, keyPairFromHistory, rotateKeys, nextCommitment, type KeyPair, type KeySetHead, type KeyRotation } from './identity.ts';
import type { HashId } from './canonical.ts';

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === 'EPERM'; } };
/**
 * Run fn while no other process does the same with this path: a lock file with the owner's pid. The lock of a dead process is
 * removed. fn MUST be short and synchronous.
 */
export function withFileLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = path + '.lock', until = Date.now() + 5000;
  for (;;) {
    let fd: number;
    try { fd = openSync(lock, 'wx', 0o600); } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e;
      let owner = 0, age = 0;
      try { owner = Number(readFileSync(lock, 'utf8')); age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }   // released meanwhile
      if (owner ? !alive(owner) : age > 1000) {
        // take it away under our own name first: another process may have done the same and already hold a new lock
        const stale = `${lock}.${process.pid}`;
        try { renameSync(lock, stale); } catch { continue; }
        const was = Number(readFileSync(stale, 'utf8'));
        if (was !== owner && was && alive(was)) try { linkSync(stale, lock); } catch { /* taken again */ }
        rmSync(stale, { force: true });
      }
      else if (Date.now() > until) throw new Error(`${path} is locked by process ${owner}`);
      else sleep(5);
      continue;
    }
    try { writeSync(fd, String(process.pid)); closeSync(fd); return fn(); } finally { rmSync(lock, { force: true }); }
  }
}

/**
 * Journal in a file: one record — one JSON line. Several processes may append (the service and the operator's command line): an
 * append takes a lock and checks the place. A line torn by a crash was never acknowledged: it is not read and is cut off by the next
 * append. The parsed records stay in memory, only what was added to the file is read.
 */
export class FileLogStorage implements LogStorage {
  private records: SignedRecord[] = [];
  /** How much of the file has been read, up to the end of the last whole line; ino — which file it was. */
  private read_to = 0;
  private ino = -1;
  constructor(readonly path: string) { mkdirSync(dirname(path), { recursive: true }); }

  private read(): SignedRecord[] {
    if (!existsSync(this.path)) { this.records = []; this.read_to = 0; return this.records; }
    const fd = openSync(this.path, 'r');
    try {
      const st = fstatSync(fd);
      if (st.ino !== this.ino || st.size < this.read_to) { this.records = []; this.read_to = 0; this.ino = st.ino; }
      if (st.size > this.read_to) {
        const b = Buffer.alloc(st.size - this.read_to);
        let n = 0;
        for (let k; n < b.length && (k = readSync(fd, b, n, b.length - n, this.read_to + n)) > 0;) n += k;
        const end = b.subarray(0, n).lastIndexOf(10) + 1;
        const add = b.toString('utf8', 0, end).split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord);
        this.records.push(...add);
        this.read_to += end;
      }
    } finally { closeSync(fd); }
    return this.records;
  }
  async head(): Promise<LogHead | null> {
    const last = this.read().at(-1);
    return last ? { author: last.author, seq: last.seq, id: recordId(last) } : null;
  }
  async append(record: SignedRecord, _id: RecordId): Promise<void> {
    withFileLock(this.path, () => {
      const n = this.read().length;
      if (record.seq !== n) throw new SeqTaken(n, record.seq);
      const fd = openSync(this.path, existsSync(this.path) ? 'r+' : 'w+', 0o600);
      try {
        ftruncateSync(fd, this.read_to);
        const b = Buffer.from(JSON.stringify(record) + '\n');
        for (let off = 0; off < b.length;) off += writeSync(fd, b, off, b.length - off, this.read_to + off);
        fsyncSync(fd);
      } finally { closeSync(fd); }
    });
  }
  async get(seq: number): Promise<SignedRecord | null> { return this.read()[seq] ?? null; }
  async list(fromSeq = 0, toSeq = Infinity): Promise<SignedRecord[]> { return this.read().slice(Math.max(0, fromSeq), toSeq === Infinity ? undefined : toSeq + 1); }
}

/**
 * Participant's key file: { did, seed_hex, root?, next, inception?, rotations?, previous_hex? }. Mode 0600. It is a secret — do not
 * commit it. root — a root key set with SLH-DSA (accreditor, issuer): a key that signs rarely and lives long. The next-key secret is
 * always in a separate file (nextPath, by default next to the key file): it SHOULD be taken off the machine (another device,
 * paper). Then a stolen key file does not allow rotating the keys in the owner's place.
 */
interface KeyFile { did: string; seed_hex: string; root?: boolean; next: HashId; inception?: KeySetHead; rotations?: KeyRotation[]; previous_hex?: string[] }
interface NextFile { did: string; next_hex: string }
export const nextPathOf = (path: string): string => path.replace(/\.json$/, '') + '.next.json';

const writeSecret = writeJson;
const fileOf = (k: KeyPair): KeyFile => ({ did: k.did, seed_hex: toHex(k.secretKey), ...(k.root ? { root: true } : {}), next: k.keyset.next,
  ...(k.gen > 0 ? { inception: k.inception, rotations: k.rotations, previous_hex: k.previous.map(toHex) } : {}) });

export function createKeyFile(path: string, opts: { root?: boolean; nextPath?: string } = {}): KeyPair {
  if (existsSync(path)) throw new Error(`the key file already exists: ${path}`);
  const next = crypto.getRandomValues(new Uint8Array(32));
  const k = generateKeyPair({ ...(opts.root ? { root: true } : {}), next });
  writeSecret(opts.nextPath ?? nextPathOf(path), { did: k.did, next_hex: toHex(next) } satisfies NextFile);
  writeSecret(path, fileOf(k));
  return k;
}

export function loadKeyFile(path: string): KeyPair {
  if (!existsSync(path)) throw new Error(`no key file: ${path} — run init first`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  const seed = fromHex(j.seed_hex);
  const k = j.rotations?.length
    ? keyPairFromHistory({ seed, root: !!j.root, next: j.next, inception: j.inception!, rotations: j.rotations, previous: (j.previous_hex ?? []).map(fromHex) })
    : keyPairFromSeed(seed, { root: !!j.root, next: j.next });
  if (k.did !== j.did) throw new Error('the key file is corrupted: the did does not match the seed');
  return k;
}

/**
 * Rotate keys by file (spec 01 §Key rotation). nextPath — the next-key secret announced in advance (by default next to the key
 * file). The new next-key secret is written to afterPath (by default — where the previous one was), the used one is destroyed.
 * keys — the pair in memory: it is changed in place. Returns the rotation record — it is published in the journal.
 */
export function rotateKeyFile(path: string, keys: KeyPair, o: { nextPath?: string; afterPath?: string; now?: Date; leaked?: boolean } = {}): KeyRotation {
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  if (j.did !== keys.did) throw new Error('the key file belongs to another participant');
  const nextPath = o.nextPath ?? nextPathOf(path), afterPath = o.afterPath ?? nextPath;
  if (!existsSync(nextPath)) throw new Error(`the next-key secret is required: there is no file ${nextPath}`);
  // a previous attempt may have stopped after the key file was written: then the right secret is still in the .new file
  const fits = [nextPath, afterPath + '.new'].filter(existsSync).map(p => JSON.parse(readFileSync(p, 'utf8')) as NextFile)
    .find(n => n.did === keys.did && nextCommitment(fromHex(n.next_hex), { root: keys.root }) === keys.keyset.next);
  if (!fits) throw new Error('the next-key secret is not the one announced by the current keys');
  const after = crypto.getRandomValues(new Uint8Array(32));
  const rot = rotateKeys(keys, fromHex(fits.next_hex), { after, ...(o.now ? { now: o.now } : {}), ...(o.leaked ? { leaked: true } : {}) });
  writeSecret(afterPath + '.new', { did: keys.did, next_hex: toHex(after) } satisfies NextFile);
  writeSecret(path, fileOf(keys));
  renameSync(afterPath + '.new', afterPath);
  if (afterPath !== nextPath) rmSync(nextPath, { force: true });
  return rot;
}
