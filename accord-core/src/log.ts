// Participant's journal. spec: 02 §Journal
import { tap } from './tap.ts';
import { recordId, signRecord, verifyRecord, type NewRecord, type RecordId, type SignedRecord } from './record.ts';
import { knownGen, sigGen, verifyRotation, type Did, type KeyPair } from './identity.ts';
import { fromB64u } from './bytes.ts';

/** Journal head: the last record. */
export interface LogHead { author: Did; seq: number; id: RecordId }

/**
 * Placeholder of a private record when the journal is served to someone the record is not addressed to (spec 02
 * §Private records, ADR 0029): its place in the chain (seq, prev, id) without the content. The id is confirmed by the
 * author's next record — its prev.
 */
export interface RedactedRecord { v: 0; redacted: true; author: Did; seq: number; prev: RecordId | null; id: RecordId }
export const isRedacted = (r: unknown): r is RedactedRecord => typeof r === 'object' && r !== null && (r as { redacted?: unknown }).redacted === true;
/** Whether reader may read the record: public, its own or addressed to it. */
export function readableBy(r: SignedRecord, reader: Did | null): boolean {
  if (r.visibility === 'public') return true;
  if (reader === r.author) return true;
  return typeof r.visibility === 'object' && reader !== null && r.visibility.to.includes(reader);
}
/** The record as served to reader: the record itself or a placeholder. */
export const redactFor = (r: SignedRecord, reader: Did | null): SignedRecord | RedactedRecord =>
  readableBy(r, reader) ? r : { v: 0, redacted: true, author: r.author, seq: r.seq, prev: r.prev, id: recordId(r) };

/**
 * Storage of one author's journal. Implemented by each participant
 * (a file, SQLite, …). append MUST save the record atomically.
 */
export interface LogStorage {
  head(): Promise<LogHead | null>;
  append(record: SignedRecord, id: RecordId): Promise<void>;
  get(seq: number): Promise<SignedRecord | null>;
  list(fromSeq?: number, toSeq?: number): Promise<SignedRecord[]>;
}

/** In-memory storage — for tests and experiments. */
export class MemoryLogStorage implements LogStorage {
  private records: SignedRecord[] = [];
  private lastId: RecordId | null = null;
  async head(): Promise<LogHead | null> {
    const last = this.records.at(-1);
    return last && this.lastId ? { author: last.author, seq: last.seq, id: this.lastId } : null;
  }
  async append(record: SignedRecord, id: RecordId): Promise<void> {
    if (record.seq !== this.records.length) throw new Error(`expected seq ${this.records.length}, got ${record.seq}`);
    this.records.push(record);
    this.lastId = id;
  }
  async get(seq: number): Promise<SignedRecord | null> { return this.records[seq] ?? null; }
  async list(fromSeq = 0, toSeq = Infinity): Promise<SignedRecord[]> {
    return this.records.filter(r => r.seq >= fromSeq && r.seq <= toSeq);
  }
}

export type LogEntry = Omit<NewRecord, 'seq' | 'prev'>;

/** A participant's own journal: sets seq and prev itself, signs, saves. */
export class Log {
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(r: SignedRecord) => void>();

  /** Subscription to new records added through this object. Returns an unsubscribe function. */
  onAppend(fn: (r: SignedRecord) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  private constructor(private readonly keys: KeyPair, private readonly storage: LogStorage) {}

  static async open(keys: KeyPair, storage: LogStorage): Promise<Log> {
    const head = await storage.head();
    if (head && head.author !== keys.did) throw new Error(`the journal belongs to ${head.author}, but the key is of ${keys.did}`);
    return new Log(keys, storage);
  }

  get author(): Did { return this.keys.did; }

  /** Adds a record. Calls are queued so that there are never two records with the same seq. */
  append(entry: LogEntry): Promise<SignedRecord> {
    const run = this.queue.then(async () => {
      const head = await this.storage.head();
      const record = signRecord(this.keys, { ...entry, seq: head ? head.seq + 1 : 0, prev: head ? head.id : null });
      await this.storage.append(record, recordId(record));
      tap({ seen_by: record.author, dir: 'record', channel: 'log', record });
      for (const fn of this.listeners) { try { fn(record); } catch { /* a listener must not break the journal */ } }
      return record;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  head(): Promise<LogHead | null> { return this.storage.head(); }
  get(seq: number): Promise<SignedRecord | null> { return this.storage.get(seq); }
  list(fromSeq?: number, toSeq?: number): Promise<SignedRecord[]> { return this.storage.list(fromSeq, toSeq); }
}

export interface ChainError { seq: number | null; index: number; error: string }
export type ChainResult =
  | { ok: true; head: LogHead | null }
  | { ok: false; errors: ChainError[] };

/** Key rotation record in the author's journal: the body is a KeyRotation (spec 01 §Key rotation, spec 02). */
export const RT_KEYS_ROTATED = 'accord.keys.rotated';

/**
 * Verifies a segment of one author's journal: signatures, consecutive seq, prev links. After a key rotation record all
 * following records MUST be signed by the new set (or a later one): otherwise it is a forgery with the previous key.
 * anchor — a head the checker already knows. The segment must continue it. Without anchor the segment must start at seq 0.
 */
export function verifyChain(records: unknown[], anchor?: LogHead): ChainResult {
  const errors: ChainError[] = [];
  let expectedSeq = anchor ? anchor.seq + 1 : 0;
  let expectedPrev: RecordId | null = anchor ? anchor.id : null;
  const author: Did | undefined = anchor?.author;
  let head: LogHead | null = anchor ?? null;
  // rotations already known to the checker apply to the continuation too: the previous set is rejected at any
  // created_at (spec 01)
  let minGen = anchor ? knownGen(anchor.author) : 0;

  records.forEach((raw, index) => {
    if (isRedacted(raw)) {
      const x = raw, seq = Number.isSafeInteger(x.seq) ? x.seq : null;
      const who = head?.author ?? author ?? x.author;
      if (x.v !== 0 || typeof x.id !== 'string' || Object.keys(x).length !== 6) { errors.push({ seq, index, error: 'private record placeholder: fields' }); return; }
      if (x.author !== who) errors.push({ seq, index, error: `another author: ${x.author}` });
      if (x.seq !== expectedSeq) errors.push({ seq, index, error: `placeholder out of place: expected seq ${expectedSeq}` });
      if (x.prev !== expectedPrev) errors.push({ seq, index, error: 'prev does not match the id of the previous record' });
      expectedSeq = x.seq + 1; expectedPrev = x.id; head = { author: x.author, seq: x.seq, id: x.id };
      return;
    }
    const res = verifyRecord(raw);
    const seq = typeof (raw as SignedRecord)?.seq === 'number' ? (raw as SignedRecord).seq : null;
    if (!res.ok) { errors.push(...res.errors.map(error => ({ seq, index, error }))); return; }
    const r = raw as SignedRecord;
    const who = head?.author ?? author ?? r.author;
    if (r.author !== who) errors.push({ seq, index, error: `another author: ${r.author}` });
    if (r.seq !== expectedSeq) errors.push({ seq, index, error: r.seq > expectedSeq ? `gap: expected seq ${expectedSeq}` : `repeat or rollback: expected seq ${expectedSeq}` });
    if (r.prev !== expectedPrev) errors.push({ seq, index, error: 'prev does not match the id of the previous record' });
    const gen = (() => { try { return sigGen(fromB64u(r.sig)); } catch { return null; } })() ?? 0;
    if (gen < minGen) errors.push({ seq, index, error: `signed by the previous key set (${gen}) after the rotation to ${minGen}` });
    if (r.type === RT_KEYS_ROTATED) {
      const v = verifyRotation(r.body);
      if (!v.ok) errors.push(...v.errors.map(error => ({ seq, index, error: `key rotation: ${error}` })));
      else if (v.rotation.did !== r.author) errors.push({ seq, index, error: 'key rotation of another did' });
      else minGen = Math.max(minGen, v.rotation.n);
    }
    expectedSeq = r.seq + 1;
    expectedPrev = res.id;
    head = { author: r.author, seq: r.seq, id: res.id };
  });

  return errors.length ? { ok: false, errors } : { ok: true, head };
}

/** Proof of a fork: two correctly signed different records of one author with the same seq. */
export interface ForkProof { author: Did; seq: number; records: [SignedRecord, SignedRecord] }

export function detectFork(a: unknown, b: unknown): ForkProof | null {
  const ra = verifyRecord(a), rb = verifyRecord(b);
  if (!ra.ok || !rb.ok) return null;
  const x = a as SignedRecord, y = b as SignedRecord;
  if (x.author !== y.author || x.seq !== y.seq || ra.id === rb.id) return null;
  return { author: x.author, seq: x.seq, records: [x, y] };
}

/** Checks whether a pair is a proof of a fork (for example, if someone else sent it). */
export const isForkProof = (p: ForkProof): boolean => detectFork(p.records[0], p.records[1]) !== null;

/** Parsing a received proof of a fork: null if it is not a proof. */
export function asForkProof(x: unknown): ForkProof | null {
  const p = x as Partial<ForkProof> | null;
  if (!p || typeof p !== 'object' || !Array.isArray(p.records) || p.records.length !== 2) return null;
  const f = detectFork(p.records[0], p.records[1]);
  return f && f.author === p.author && f.seq === p.seq ? f : null;
}

/** Find a fork: a signed record known earlier and the author's record with the same seq but different. */
export function findFork(known: readonly unknown[], fetched: readonly unknown[]): ForkProof | null {
  const bySeq = new Map<number, unknown>();
  for (const r of fetched) if (r && typeof r === 'object' && Number.isSafeInteger((r as SignedRecord).seq)) bySeq.set((r as SignedRecord).seq, r);
  for (const k of known) {
    const other = k && typeof k === 'object' ? bySeq.get((k as SignedRecord).seq) : undefined;
    const f = other === undefined ? null : detectFork(k, other);
    if (f) return f;
  }
  return null;
}
