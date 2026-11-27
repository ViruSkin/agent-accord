// Файловые помощники для участников концепта: журнал в JSONL и файл ключей.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { recordId, type RecordId, type SignedRecord } from './record.ts';
import type { LogHead, LogStorage } from './log.ts';
import { fromHex, toHex } from './bytes.ts';
import { generateKeyPair, keyPairFromSeed, keyPairFromHistory, rotateKeys, nextCommitment, derivedNextSecret, type KeyPair, type KeySet, type KeyRotation } from './identity.ts';
import type { HashId } from './canonical.ts';

/** Журнал в файле: одна запись — одна строка JSON. Файл читается при каждом обращении. */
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
    if (record.seq !== n) throw new Error(`ожидался seq ${n}, получен ${record.seq}`);
    appendFileSync(this.path, JSON.stringify(record) + '\n');
  }
  async get(seq: number): Promise<SignedRecord | null> { return this.read()[seq] ?? null; }
  async list(fromSeq = 0, toSeq = Infinity): Promise<SignedRecord[]> {
    return this.read().filter(r => r.seq >= fromSeq && r.seq <= toSeq);
  }
}

/**
 * Файл ключей участника: { did, seed_hex, root?, next?, inception?, rotations?, previous_hex? }. Права 0600. Секрет — не
 * коммитить. root — корневой набор с SLH-DSA (аккредитор, эмитент): ключ, которым подписывают редко и который живёт долго.
 * nextPath — запасной секрет (следующий набор) отдельным файлом: его СЛЕДУЕТ унести с машины (другое устройство, бумага).
 * Тогда украденный файл ключей не даёт сменить ключи за владельца. Без nextPath следующий набор выводится из seed.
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
  if (existsSync(path)) throw new Error(`файл ключей уже есть: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const next = opts.nextPath ? crypto.getRandomValues(new Uint8Array(32)) : undefined;
  const k = generateKeyPair({ ...(opts.root ? { root: true } : {}), ...(next ? { next } : {}) });
  if (next) writeSecret(opts.nextPath!, { did: k.did, next_hex: toHex(next) } satisfies NextFile);
  writeSecret(path, fileOf(k, !!next));
  return k;
}

export function loadKeyFile(path: string): KeyPair {
  if (!existsSync(path)) throw new Error(`нет файла ключей: ${path} — сначала init`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  const seed = fromHex(j.seed_hex);
  const k = j.rotations?.length
    ? keyPairFromHistory({ seed, root: !!j.root, next: j.next ?? nextCommitment(derivedNextSecret(seed), { root: !!j.root }), inception: j.inception!, rotations: j.rotations, previous: (j.previous_hex ?? []).map(fromHex) })
    : keyPairFromSeed(seed, { root: !!j.root, ...(j.next ? { next: j.next } : {}) });
  if (k.did !== j.did) throw new Error('файл ключей повреждён: did не совпадает с seed');
  return k;
}

/**
 * Сменить ключи по файлу (spec 01 §Смена ключей). nextPath — запасной секрет, объявленный заранее; если ключи
 * созданы без отдельного запасного секрета, он выводится из нынешнего (такая первая смена не спасает от кражи файла
 * ключей — только от взлома алгоритма; дальше запасной секрет уже отдельный). Новый запасной секрет пишется в afterPath
 * (по умолчанию — туда же, где был прежний). keys — пара в памяти: она меняется на месте. Возвращает запись о смене —
 * её публикуют в журнал.
 */
export function rotateKeyFile(path: string, keys: KeyPair, o: { nextPath?: string; afterPath?: string; now?: Date } = {}): KeyRotation {
  const j = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  if (j.did !== keys.did) throw new Error('файл ключей — другого участника');
  let next: Uint8Array;
  if (o.nextPath && existsSync(o.nextPath)) {
    const n = JSON.parse(readFileSync(o.nextPath, 'utf8')) as NextFile;
    if (n.did !== keys.did) throw new Error('запасной секрет — другого участника');
    next = fromHex(n.next_hex);
  } else if (!j.next) next = derivedNextSecret(keys.secretKey);
  else throw new Error('нужен запасной секрет: ключи созданы с отдельным следующим набором');
  const after = crypto.getRandomValues(new Uint8Array(32));
  const afterPath = o.afterPath ?? o.nextPath ?? path.replace(/\.json$/, '') + '.next.json';
  const rot = rotateKeys(keys, next, { after, ...(o.now ? { now: o.now } : {}) });
  writeSecret(afterPath + '.new', { did: keys.did, next_hex: toHex(after) } satisfies NextFile);
  writeSecret(path, fileOf(keys, true));
  renameSync(afterPath + '.new', afterPath);
  return rot;
}
