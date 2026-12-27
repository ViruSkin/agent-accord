// Сообщения и квитанции «участник ↔ индексатор». spec: 03
import { canonicalBytes, HASH_ID_RE } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import type { RecordId } from './record.ts';

export const MT_INDEXER_SCHEMAS = 'indexer.schemas';
export const MT_INDEXER_SCHEMA_LIST = 'indexer.schema_list';
export const MT_INDEXER_REGISTER = 'indexer.register';
/** Поток: участник получает свои квитанции в момент выдачи (WebSocket). */
export const MT_INDEXER_WATCH = 'indexer.watch';
export const MT_INDEXER_RECEIPT = 'indexer.receipt';
/** Доказательство развилки журнала автора (02 §Развилка): прислать может кто угодно. */
export const MT_INDEXER_FORK = 'indexer.fork';
export const MT_INDEXER_FORK_ACCEPTED = 'indexer.fork.accepted';
/** Удаление по решению суда (spec 03 §Удаление по решению суда): ордер с scope.remove → запись об исполнении. */
export const MT_INDEXER_REMOVE = 'indexer.remove';
export const MT_INDEXER_REMOVED = 'indexer.removed';
/** Запись в журнале индексатора: по какому ордеру какие записи автора больше не выдаются. */
export const RT_INDEXER_REMOVED = 'indexer.removed';

export const RECEIPT_SIG_DOMAIN = 'accord/receipt/v0\n';

/** Квитанция: индексатор подтверждает, что принял журнал автора до головы head и какие записи взял. */
export interface UnsignedReceipt {
  v: 0;
  indexer: Did;
  author: Did;
  seq: number;          // seq головы журнала автора, до которой индексатор дочитал
  head: RecordId;       // id этой головы
  accepted: RecordId[]; // записи этой порции, принятые по схеме
  rejected: { id: RecordId; errors: string[] }[];
  accepted_at: string;
}
export interface Receipt extends UnsignedReceipt { sig: string }

const FIELDS = ['v', 'indexer', 'author', 'seq', 'head', 'accepted', 'rejected', 'accepted_at'] as const;

export function receiptSigningBytes(r: UnsignedReceipt): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of FIELDS) u[k] = r[k];
  return concat(utf8(RECEIPT_SIG_DOMAIN), canonicalBytes(u));
}

export function signReceipt(indexer: KeyPair, r: Omit<UnsignedReceipt, 'v' | 'indexer'>): Receipt {
  const u: UnsignedReceipt = { v: 0, indexer: indexer.did, ...r };
  return { ...u, sig: toB64u(signBytes(indexer, receiptSigningBytes(u))) };
}

export function verifyReceipt(raw: unknown): { ok: true; receipt: Receipt } | { ok: false; errors: string[] } {
  const r = raw as Receipt;
  const e: string[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['квитанция — объект'] };
  for (const k of Object.keys(r)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: лишнее поле`);
  if (r.v !== 0) e.push('v: 0');
  if (!isDid(r.indexer) || !isDid(r.author)) e.push('indexer, author: did');
  if (!Number.isSafeInteger(r.seq) || r.seq < 0) e.push('seq: целое ≥ 0');
  if (typeof r.head !== 'string' || !HASH_ID_RE.test(r.head)) e.push('head: id записи');
  if (!Array.isArray(r.accepted) || !r.accepted.every(x => typeof x === 'string' && HASH_ID_RE.test(x))) e.push('accepted: список id');
  if (!Array.isArray(r.rejected)) e.push('rejected: список');
  if (typeof r.accepted_at !== 'string' || Number.isNaN(Date.parse(r.accepted_at))) e.push('accepted_at: время');
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(r.sig); } catch { return { ok: false, errors: ['sig: base64url'] }; }
  if (!verifyBytes(r.indexer, sig, receiptSigningBytes(r))) return { ok: false, errors: ['sig: подпись не сходится'] };
  return { ok: true, receipt: r };
}

// ---------- получение схем индексатора ----------
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyRecord, type SignedRecord } from './record.ts';
import { schemaErrors, schemaId, RT_SCHEMA, type SchemaBody } from './schema.ts';

export interface IndexerSchema { id: RecordId; name: string; version: string; body: SchemaBody }

/** Запросить схемы индексатора и проверить их: подпись, автор, формат. */
export async function fetchIndexerSchemas(channel: Channel, keys: KeyPair, indexer: Did): Promise<IndexerSchema[]> {
  const res = await request(channel, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_SCHEMAS, body: null }), MT_INDEXER_SCHEMA_LIST);
  const out: IndexerSchema[] = [];
  for (const r of (res.body as unknown as { schemas: SignedRecord[] }).schemas ?? []) {
    const v = verifyRecord(r);
    if (!v.ok || r.author !== indexer || r.type !== RT_SCHEMA) throw new Error('индексатор прислал некорректную схему');
    const body = r.body as unknown as SchemaBody;
    const e = schemaErrors(body);
    if (e.length) throw new Error(`схема ${body.name}: ${e.join('; ')}`);
    const id = schemaId(body);
    if (!out.some(s => s.id === id)) out.push({ id, name: body.name, version: body.version, body });
  }
  return out;
}

// ---------- схемы у самого участника ----------

/** Схемы, по которым участник пишет записи, — у него самого (агенту без индексатора). Тело ответа: { schemas: SchemaBody[] }. */
export const MT_SCHEMAS_GET = 'accord.schemas.get';
export const MT_SCHEMAS = 'accord.schemas';

/** Получить схемы участника. Id схемы — хеш её тела, поэтому подменить схему под чужим id нельзя. */
export async function fetchParticipantSchemas(channel: Channel, keys: KeyPair, participant: Did): Promise<IndexerSchema[]> {
  const res = await request(channel, keys, createEnvelope(keys, { to: participant, type: MT_SCHEMAS_GET, body: null }), MT_SCHEMAS);
  const out: IndexerSchema[] = [];
  for (const body of (res.body as unknown as { schemas?: SchemaBody[] }).schemas ?? []) {
    const e = schemaErrors(body);
    if (e.length) throw new Error(`схема ${(body as { name?: string })?.name}: ${e.join('; ')}`);
    const id = schemaId(body);
    if (!out.some(s => s.id === id)) out.push({ id, name: body.name, version: body.version, body });
  }
  return out;
}

/** Сообщить индексатору о развилке журнала автора (02 §Развилка). Индексатор сам проверит доказательство. */
export async function reportFork(channel: Channel, keys: KeyPair, indexer: Did, proof: import('./log.ts').ForkProof): Promise<void> {
  await request(channel, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_FORK, body: proof as never }), MT_INDEXER_FORK_ACCEPTED);
}
