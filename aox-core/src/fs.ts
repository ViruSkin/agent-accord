// Файловые помощники для участников концепта: журнал в JSONL и файл ключей.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { recordId, type RecordId, type SignedRecord } from './record.ts';
import type { LogHead, LogStorage } from './log.ts';
import { fromHex, toHex } from './bytes.ts';
import { generateKeyPair, keyPairFromSeed, type KeyPair } from './identity.ts';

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

/** Файл ключей участника: { did, seed_hex, root? }. Права 0600. Секрет — не коммитить.
 *  root — корневой набор с SLH-DSA (аккредитор, эмитент): ключ, которым подписывают редко и который живёт долго. */
export function createKeyFile(path: string, opts: { root?: boolean } = {}): KeyPair {
  if (existsSync(path)) throw new Error(`файл ключей уже есть: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const k = generateKeyPair(opts);
  writeFileSync(path, JSON.stringify({ did: k.did, seed_hex: toHex(k.secretKey), ...(k.root ? { root: true } : {}) }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return k;
}

export function loadKeyFile(path: string): KeyPair {
  if (!existsSync(path)) throw new Error(`нет файла ключей: ${path} — сначала init`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as { did: string; seed_hex: string; root?: boolean };
  const k = keyPairFromSeed(fromHex(j.seed_hex), { root: !!j.root });
  if (k.did !== j.did) throw new Error('файл ключей повреждён: did не совпадает с seed');
  return k;
}
