// Participant's journal. spec: 02 §Journal
import { tap } from './tap.ts';
import { headerId, headerSigningBytes, recordHeader, recordId, signRecordApart, verifyRecord, type NewRecord, type RecordHeader, type RecordId, type SignedRecord } from './record.ts';
import { HASH_ID_RE } from './canonical.ts';
import { isTime } from './time.ts';
import { isDid, knownGen, sigGen, verifyBytes, verifyRotation, type Did, type KeyPair } from './identity.ts';
import { fromB64u } from './bytes.ts';

/** Journal head: the last record. */
export interface LogHead { author: Did; seq: number; id: RecordId }

/**
 * Placeholder of a private record when the journal is served to someone the record is not addressed to (spec 02
 * §Private records, ADR 0029, 0116): the header signed by the author, without the content. Whoever serves the journal can neither
 * invent such an entry nor pass a public record off as a private one.
 */
export interface RedactedRecord extends RecordHeader { redacted: true; sig: string; removed?: string }
export const isRedacted = (r: unknown): r is RedactedRecord => typeof r === 'object' && r !== null && (r as { redacted?: unknown }).redacted === true;
/** id of a journal entry: of a record or of its placeholder. */
export const entryId = (r: SignedRecord | RedactedRecord): RecordId => isRedacted(r) ? headerId(r) : recordId(r);
export function redactedErrors(x: RedactedRecord, o: { anchored?: boolean } = {}): string[] {
  if (x.v !== 0 || Object.keys(x).length !== (x.removed === undefined ? 9 : 10) || (x.removed !== undefined && (typeof x.removed !== 'string' || !HASH_ID_RE.test(x.removed))) || !isDid(x.author) || !Number.isSafeInteger(x.seq) || x.seq < 0 || (x.prev !== null && (typeof x.prev !== 'string' || !HASH_ID_RE.test(x.prev)))
    || !isTime(x.created_at) || typeof x.content !== 'string' || !HASH_ID_RE.test(x.content) || typeof x.sig !== 'string') return ['private record placeholder: fields'];
  if (x.open !== false && x.removed === undefined) return ['a public record is hidden behind a placeholder'];
  try { return verifyBytes(x.author, fromB64u(x.sig), headerSigningBytes(x), { at: x.created_at, ...o }) ? [] : ['private record placeholder: the signature does not match']; } catch { return ['private record placeholder: signature']; }
}
/** Whether reader may read the record: public, its own or addressed to it. */
export function readableBy(r: SignedRecord, reader: Did | null): boolean {
  if (r.visibility === 'public') return true;
  if (reader === r.author) return true;
  return typeof r.visibility === 'object' && reader !== null && r.visibility.to.includes(reader);
}
/** The record as served to reader: the record itself or a placeholder. */
export const redactFor = (r: SignedRecord, reader: Did | null): SignedRecord | RedactedRecord =>
  readableBy(r, reader) ? r : { redacted: true, ...recordHeader(r), sig: r.sig };

/** The place in the journal is already taken: append failed and changed nothing. */
export class SeqTaken extends Error { constructor(expected: number, got: number) { super(`expected seq ${expected}, got ${got}`); } }

/**
 * Storage of one author's journal. Implemented by each participant
 * (a file, SQLite, …). append MUST save the record atomically and throw SeqTaken if record.seq is not the next one: two records
 * with one seq are a provable fork of one's own journal.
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
    if (record.seq !== this.records.length) throw new SeqTaken(this.records.length, record.seq);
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
      let record: SignedRecord;
      // another process (the operator's command line) may write to the same journal: if it was first, take the next place
      for (let attempt = 0; ; attempt++) {
        const head = await this.storage.head();
        record = await signRecordApart(this.keys, { ...entry, seq: head ? head.seq + 1 : 0, prev: head ? head.id : null });
        try { await this.storage.append(record, recordId(record)); break; } catch (e) { if (!(e instanceof SeqTaken) || attempt >= 20) throw e; }
      }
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
  if (!Array.isArray(records)) return { ok: false, errors: [{ seq: null, index: 0, error: 'the journal must be a list of records' }] };
  let expectedSeq = anchor ? anchor.seq + 1 : 0;
  let expectedPrev: RecordId | null = anchor ? anchor.id : null;
  const author: Did | undefined = anchor?.author;
  let head: LogHead | null = anchor ?? null;
  // rotations already known to the checker apply to the continuation too: the previous set is rejected at any
  // created_at (spec 01)
  let minGen = anchor ? knownGen(anchor.author) : 0;

  // what comes before a record by a newer key set was written before the rotation: its place in the journal establishes the time
  const genOf = (raw: unknown) => { try { return sigGen(fromB64u((raw as SignedRecord).sig)) ?? 0; } catch { return 0; } };
  const gens = records.map(genOf), laterGen: number[] = [];
  for (let i = records.length - 1, m = 0; i >= 0; i--) { laterGen[i] = m; m = Math.max(m, gens[i]!); }

  records.forEach((raw, index) => {
    const gen = gens[index]!, anchored = gen < laterGen[index]! ? { anchored: true } : {};
    if (isRedacted(raw)) {
      const x = raw, seq = Number.isSafeInteger(x.seq) ? x.seq : null;
      const who = head?.author ?? author ?? x.author;
      const e = redactedErrors(x, anchored);
      if (e.length) { errors.push(...e.map(error => ({ seq, index, error }))); return; }
      if (gen < minGen) errors.push({ seq, index, error: `signed by the previous key set (${gen}) after the rotation to ${minGen}` });
      if (x.author !== who) errors.push({ seq, index, error: `another author: ${x.author}` });
      if (x.seq !== expectedSeq) errors.push({ seq, index, error: `placeholder out of place: expected seq ${expectedSeq}` });
      if (x.prev !== expectedPrev) errors.push({ seq, index, error: 'prev does not match the id of the previous record' });
      expectedSeq = x.seq + 1; expectedPrev = headerId(x); head = { author: x.author, seq: x.seq, id: expectedPrev };
      return;
    }
    const res = verifyRecord(raw, anchored);
    const seq = typeof (raw as SignedRecord)?.seq === 'number' ? (raw as SignedRecord).seq : null;
    if (!res.ok) { errors.push(...res.errors.map(error => ({ seq, index, error }))); return; }
    const r = raw as SignedRecord;
    const who = head?.author ?? author ?? r.author;
    if (r.author !== who) errors.push({ seq, index, error: `another author: ${r.author}` });
    if (r.seq !== expectedSeq) errors.push({ seq, index, error: r.seq > expectedSeq ? `gap: expected seq ${expectedSeq}` : `repeat or rollback: expected seq ${expectedSeq}` });
    if (r.prev !== expectedPrev) errors.push({ seq, index, error: 'prev does not match the id of the previous record' });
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
