// File helpers for concept participants: a journal in JSONL and a key file.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { recordId, type RecordId, type SignedRecord } from './record.ts';
import type { LogHead, LogStorage } from './log.ts';
import { fromHex, toHex } from './bytes.ts';
import { generateKeyPair, keyPairFromSeed, keyPairFromHistory, rotateKeys, nextCommitment, derivedNextSecret, type KeyPair, type KeySet, type KeyRotation } from './identity.ts';
import type { HashId } from './canonical.ts';

/** Journal in a file: one record — one JSON line. The file is read on every access. */
export class FileLogStorage implements LogStorage {
  constructor(readonly path: string) { mkdirSync(dirname(path), { recursive: true }); }

  private read(): SignedRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord);
  }
  async head(): Promise<LogHead | null> {
    const last = this.read().at(-1);
    return last ? { author: last.author, seq: last.seq, id: recordId(last) } : null;
  }
  async append(record: SignedRecord, _id: RecordId): Promise<void> {
    const n = this.read().length;
    if (record.seq !== n) throw new Error(`expected seq ${n}, got ${record.seq}`);
    appendFileSync(this.path, JSON.stringify(record) + '\n');
  }
  async get(seq: number): Promise<SignedRecord | null> { return this.read()[seq] ?? null; }
  async list(fromSeq = 0, toSeq = Infinity): Promise<SignedRecord[]> {
    return this.read().filter(r => r.seq >= fromSeq && r.seq <= toSeq);
  }
}

/**
 * Participant's key file: { did, seed_hex, root?, next?, inception?, rotations?, previous_hex? }. Mode 0600. It is a
 * secret — do not commit it. root — a root key set with SLH-DSA (accreditor, issuer): a key that signs rarely and lives
 * long. nextPath — the next-key secret (the next set) in a separate file: it SHOULD be taken off the machine (another
 * device, paper). Then a stolen key file does not allow rotating the keys in the owner's place. Without nextPath the
 * next set is derived from the seed.
 */
interface KeyFile { did: string; seed_hex: string; root?: boolean; next?: HashId; inception?: KeySet; rotations?: KeyRotation[]; previous_hex?: string[] }
interface NextFile { did: string; next_hex: string }

function writeSecret(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
const fileOf = (k: KeyPair, separateNext: boolean): KeyFile => ({ did: k.did, seed_hex: toHex(k.secretKey), ...(k.root ? { root: true } : {}), ...(separateNext ? { next: k.keyset.next } : {}),
  ...(k.gen > 0 ? { inception: k.inception, rotations: k.rotations, previous_hex: k.previous.map(toHex) } : {}) });

export function createKeyFile(path: string, opts: { root?: boolean; nextPath?: string } = {}): KeyPair {
  if (existsSync(path)) throw new Error(`the key file already exists: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const next = opts.nextPath ? crypto.getRandomValues(new Uint8Array(32)) : undefined;
  const k = generateKeyPair({ ...(opts.root ? { root: true } : {}), ...(next ? { next } : {}) });
  if (next) writeSecret(opts.nextPath!, { did: k.did, next_hex: toHex(next) } satisfies NextFile);
  writeSecret(path, fileOf(k, !!next));
  return k;
}

export function loadKeyFile(path: string): KeyPair {
  if (!existsSync(path)) throw new Error(`no key file: ${path} — run init first`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  const seed = fromHex(j.seed_hex);
  const k = j.rotations?.length
    ? keyPairFromHistory({ seed, root: !!j.root, next: j.next ?? nextCommitment(derivedNextSecret(seed), { root: !!j.root }), inception: j.inception!, rotations: j.rotations, previous: (j.previous_hex ?? []).map(fromHex) })
    : keyPairFromSeed(seed, { root: !!j.root, ...(j.next ? { next: j.next } : {}) });
  if (k.did !== j.did) throw new Error('the key file is corrupted: the did does not match the seed');
  return k;
}

/**
 * Rotate keys by file (spec 01 §Key rotation). nextPath — the next-key secret announced in advance; if the keys were
 * created without a separate next-key secret, it is derived from the current one (such a first rotation does not save
 * from theft of the key file — only from a broken algorithm; after that the next-key secret is separate). The new
 * next-key secret is written to afterPath (by default — where the previous one was). keys — the pair in memory: it is
 * changed in place. Returns the rotation record — it is published in the journal.
 */
export function rotateKeyFile(path: string, keys: KeyPair, o: { nextPath?: string; afterPath?: string; now?: Date } = {}): KeyRotation {
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  if (j.did !== keys.did) throw new Error('the key file belongs to another participant');
  let next: Uint8Array;
  if (o.nextPath && existsSync(o.nextPath)) {
    const n = JSON.parse(readFileSync(o.nextPath, 'utf8')) as NextFile;
    if (n.did !== keys.did) throw new Error('the next-key secret belongs to another participant');
    next = fromHex(n.next_hex);
  } else if (!j.next) next = derivedNextSecret(keys.secretKey);
  else throw new Error('the next-key secret is required: the keys were created with a separate next set');
  const after = crypto.getRandomValues(new Uint8Array(32));
  const afterPath = o.afterPath ?? o.nextPath ?? path.replace(/\.json$/, '') + '.next.json';
  const rot = rotateKeys(keys, next, { after, ...(o.now ? { now: o.now } : {}) });
  writeSecret(afterPath + '.new', { did: keys.did, next_hex: toHex(after) } satisfies NextFile);
  writeSecret(path, fileOf(keys, true));
  renameSync(afterPath + '.new', afterPath);
  return rot;
}
