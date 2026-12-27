// Журнал участника. spec: 02 §Журнал
import { tap } from './tap.ts';
import { recordId, signRecord, verifyRecord, type NewRecord, type RecordId, type SignedRecord } from './record.ts';
import { knownGen, sigGen, verifyRotation, type Did, type KeyPair } from './identity.ts';
import { fromB64u } from './bytes.ts';

/** Голова журнала: последняя запись. */
export interface LogHead { author: Did; seq: number; id: RecordId }

/**
 * Заглушка закрытой записи в выдаче журнала тому, кому запись не адресована (spec 02 §Закрытые записи, ADR 0029):
 * место в цепочке (seq, prev, id) без содержимого. id подтверждает следующая запись автора — её prev.
 */
export interface RedactedRecord { v: 0; redacted: true; author: Did; seq: number; prev: RecordId | null; id: RecordId }
export const isRedacted = (r: unknown): r is RedactedRecord => typeof r === 'object' && r !== null && (r as { redacted?: unknown }).redacted === true;
/** Может ли reader читать запись: публичная, своя или адресованная ему. */
export function readableBy(r: SignedRecord, reader: Did | null): boolean {
  if (r.visibility === 'public') return true;
  if (reader === r.author) return true;
  return typeof r.visibility === 'object' && reader !== null && r.visibility.to.includes(reader);
}
/** Запись для выдачи reader: сама запись или заглушка. */
export const redactFor = (r: SignedRecord, reader: Did | null): SignedRecord | RedactedRecord =>
  readableBy(r, reader) ? r : { v: 0, redacted: true, author: r.author, seq: r.seq, prev: r.prev, id: recordId(r) };

/**
 * Хранилище журнала одного автора. Реализует каждый участник у себя
 * (файл, SQLite, …). append ДОЛЖЕН сохранять запись атомарно.
 */
export interface LogStorage {
  head(): Promise<LogHead | null>;
  append(record: SignedRecord, id: RecordId): Promise<void>;
  get(seq: number): Promise<SignedRecord | null>;
  list(fromSeq?: number, toSeq?: number): Promise<SignedRecord[]>;
}

/** Хранилище в памяти — для тестов и опытов. */
export class MemoryLogStorage implements LogStorage {
  private records: SignedRecord[] = [];
  private lastId: RecordId | null = null;
  async head(): Promise<LogHead | null> {
    const last = this.records.at(-1);
    return last && this.lastId ? { author: last.author, seq: last.seq, id: this.lastId } : null;
  }
  async append(record: SignedRecord, id: RecordId): Promise<void> {
    if (record.seq !== this.records.length) throw new Error(`ожидался seq ${this.records.length}, получен ${record.seq}`);
    this.records.push(record);
    this.lastId = id;
  }
  async get(seq: number): Promise<SignedRecord | null> { return this.records[seq] ?? null; }
  async list(fromSeq = 0, toSeq = Infinity): Promise<SignedRecord[]> {
    return this.records.filter(r => r.seq >= fromSeq && r.seq <= toSeq);
  }
}

export type LogEntry = Omit<NewRecord, 'seq' | 'prev'>;

/** Собственный журнал участника: сам ставит seq и prev, подписывает, сохраняет. */
export class Log {
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(r: SignedRecord) => void>();

  /** Подписка на новые записи, добавленные через этот объект. Возвращает отписку. */
  onAppend(fn: (r: SignedRecord) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  private constructor(private readonly keys: KeyPair, private readonly storage: LogStorage) {}

  static async open(keys: KeyPair, storage: LogStorage): Promise<Log> {
    const head = await storage.head();
    if (head && head.author !== keys.did) throw new Error(`журнал принадлежит ${head.author}, а ключ — ${keys.did}`);
    return new Log(keys, storage);
  }

  get author(): Did { return this.keys.did; }

  /** Добавляет запись. Вызовы выстраиваются в очередь, чтобы не было двух записей с одним seq. */
  append(entry: LogEntry): Promise<SignedRecord> {
    const run = this.queue.then(async () => {
      const head = await this.storage.head();
      const record = signRecord(this.keys, { ...entry, seq: head ? head.seq + 1 : 0, prev: head ? head.id : null });
      await this.storage.append(record, recordId(record));
      tap({ seen_by: record.author, dir: 'record', channel: 'log', record });
      for (const fn of this.listeners) { try { fn(record); } catch { /* слушатель не ломает журнал */ } }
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

/** Запись о смене ключей в журнале автора: тело — KeyRotation (spec 01 §Смена ключей, spec 02). */
export const RT_KEYS_ROTATED = 'accord.keys.rotated';

/**
 * Проверяет отрезок журнала одного автора: подписи, подряд идущие seq, ссылки prev. После записи о смене ключей все
 * следующие записи ДОЛЖНЫ быть подписаны новым набором (или более поздним): иначе — подлог прежним ключом.
 * anchor — уже известная проверяющему голова. Отрезок должен продолжать её. Без anchor отрезок должен начинаться с seq 0.
 */
export function verifyChain(records: unknown[], anchor?: LogHead): ChainResult {
  const errors: ChainError[] = [];
  let expectedSeq = anchor ? anchor.seq + 1 : 0;
  let expectedPrev: RecordId | null = anchor ? anchor.id : null;
  const author: Did | undefined = anchor?.author;
  let head: LogHead | null = anchor ?? null;
  // смены, уже известные проверяющему, действуют и на продолжение: прежний набор отвергается при любом created_at (spec 01)
  let minGen = anchor ? knownGen(anchor.author) : 0;

  records.forEach((raw, index) => {
    if (isRedacted(raw)) {
      const x = raw, seq = Number.isSafeInteger(x.seq) ? x.seq : null;
      const who = head?.author ?? author ?? x.author;
      if (x.v !== 0 || typeof x.id !== 'string' || Object.keys(x).length !== 6) { errors.push({ seq, index, error: 'заглушка закрытой записи: поля' }); return; }
      if (x.author !== who) errors.push({ seq, index, error: `другой автор: ${x.author}` });
      if (x.seq !== expectedSeq) errors.push({ seq, index, error: `заглушка не на своём месте: ожидался seq ${expectedSeq}` });
      if (x.prev !== expectedPrev) errors.push({ seq, index, error: 'prev не совпадает с id предыдущей записи' });
      expectedSeq = x.seq + 1; expectedPrev = x.id; head = { author: x.author, seq: x.seq, id: x.id };
      return;
    }
    const res = verifyRecord(raw);
    const seq = typeof (raw as SignedRecord)?.seq === 'number' ? (raw as SignedRecord).seq : null;
    if (!res.ok) { errors.push(...res.errors.map(error => ({ seq, index, error }))); return; }
    const r = raw as SignedRecord;
    const who = head?.author ?? author ?? r.author;
    if (r.author !== who) errors.push({ seq, index, error: `другой автор: ${r.author}` });
    if (r.seq !== expectedSeq) errors.push({ seq, index, error: r.seq > expectedSeq ? `пропуск: ожидался seq ${expectedSeq}` : `повтор или откат: ожидался seq ${expectedSeq}` });
    if (r.prev !== expectedPrev) errors.push({ seq, index, error: 'prev не совпадает с id предыдущей записи' });
    const gen = (() => { try { return sigGen(fromB64u(r.sig)); } catch { return null; } })() ?? 0;
    if (gen < minGen) errors.push({ seq, index, error: `подписано прежним набором ключей (${gen}) после смены на ${minGen}` });
    if (r.type === RT_KEYS_ROTATED) {
      const v = verifyRotation(r.body);
      if (!v.ok) errors.push(...v.errors.map(error => ({ seq, index, error: `смена ключей: ${error}` })));
      else if (v.rotation.did !== r.author) errors.push({ seq, index, error: 'смена ключей чужого did' });
      else minGen = Math.max(minGen, v.rotation.n);
    }
    expectedSeq = r.seq + 1;
    expectedPrev = res.id;
    head = { author: r.author, seq: r.seq, id: res.id };
  });

  return errors.length ? { ok: false, errors } : { ok: true, head };
}

/** Доказательство развилки: две корректно подписанные разные записи одного автора с одним seq. */
export interface ForkProof { author: Did; seq: number; records: [SignedRecord, SignedRecord] }

export function detectFork(a: unknown, b: unknown): ForkProof | null {
  const ra = verifyRecord(a), rb = verifyRecord(b);
  if (!ra.ok || !rb.ok) return null;
  const x = a as SignedRecord, y = b as SignedRecord;
  if (x.author !== y.author || x.seq !== y.seq || ra.id === rb.id) return null;
  return { author: x.author, seq: x.seq, records: [x, y] };
}

/** Проверяет, является ли пара доказательством развилки (например, если её прислал кто-то другой). */
export const isForkProof = (p: ForkProof): boolean => detectFork(p.records[0], p.records[1]) !== null;

/** Разбор присланного доказательства развилки: null — если это не доказательство. */
export function asForkProof(x: unknown): ForkProof | null {
  const p = x as Partial<ForkProof> | null;
  if (!p || typeof p !== 'object' || !Array.isArray(p.records) || p.records.length !== 2) return null;
  const f = detectFork(p.records[0], p.records[1]);
  return f && f.author === p.author && f.seq === p.seq ? f : null;
}

/** Найти развилку: подписанная запись, известная раньше, и запись автора с тем же seq, но другая. */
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
