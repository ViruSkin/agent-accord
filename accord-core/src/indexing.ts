// Messages and receipts between a participant and an indexer. spec: 03
import { canonicalBytes, HASH_ID_RE } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import type { RecordId } from './record.ts';
import { AccordError } from './http.ts';

export const MT_INDEXER_SCHEMAS = 'indexer.schemas';
export const MT_INDEXER_SCHEMA_LIST = 'indexer.schema_list';
export const MT_INDEXER_REGISTER = 'indexer.register';
/** The indexer has refused us, not merely failed: introducing ourselves again changes nothing. */
export const refusedByIndexer = (e: unknown): boolean => e instanceof AccordError && (e.code === 'forbidden' || e.code === 'chain_mismatch');
/** Stream: a participant gets its receipts at the moment they are issued (WebSocket). */
export const MT_INDEXER_WATCH = 'indexer.watch';
export const MT_INDEXER_RECEIPT = 'indexer.receipt';
/** Proof of a fork in an author's journal (02 §Fork): anyone may send it. */
export const MT_INDEXER_FORK = 'indexer.fork';
export const MT_INDEXER_FORK_ACCEPTED = 'indexer.fork.accepted';
/** Removal by court decision (spec 03 §Removal by court decision): a warrant with scope.remove → a record of its execution. */
export const MT_INDEXER_REMOVE = 'indexer.remove';
export const MT_INDEXER_REMOVED = 'indexer.removed';
/** Where a participant whose public records the indexer serves is now (spec 03 §Address): { did } → { url }. */
export const MT_INDEXER_WHERE = 'indexer.where';
/** Record in the indexer's journal: by which warrant which records of the author are no longer served. */
export const RT_INDEXER_REMOVED = 'indexer.removed';

export const RECEIPT_SIG_DOMAIN = 'accord/receipt/v0\n';

/** Receipt: the indexer confirms that it has accepted the author's journal up to head and which records it took. */
export interface UnsignedReceipt {
  v: 0;
  indexer: Did;
  author: Did;
  seq: number;          // seq of the head of the author's journal up to which the indexer has read
  head: RecordId;       // id of that head
  accepted: RecordId[]; // records of this portion accepted by the schema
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
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['the receipt must be an object'] };
  for (const k of Object.keys(r)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: extra field`);
  if (r.v !== 0) e.push('v: 0');
  if (!isDid(r.indexer) || !isDid(r.author)) e.push('indexer, author: did');
  if (!Number.isSafeInteger(r.seq) || r.seq < 0) e.push('seq: an integer ≥ 0');
  if (typeof r.head !== 'string' || !HASH_ID_RE.test(r.head)) e.push('head: a record id');
  if (!Array.isArray(r.accepted) || !r.accepted.every(x => typeof x === 'string' && HASH_ID_RE.test(x))) e.push('accepted: a list of ids');
  if (!Array.isArray(r.rejected)) e.push('rejected: a list');
  if (!isTime(r.accepted_at)) e.push('accepted_at: a time');
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(r.sig); } catch { return { ok: false, errors: ['sig: base64url'] }; }
  if (!verifyBytes(r.indexer, sig, receiptSigningBytes(r), { at: r.accepted_at })) return { ok: false, errors: ['sig: the signature does not match'] };
  return { ok: true, receipt: r };
}

// ---------- getting the indexer's schemas ----------
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyRecord, type SignedRecord } from './record.ts';
import { schemaErrors, schemaId, RT_SCHEMA, type SchemaBody } from './schema.ts';

export interface IndexerSchema { id: RecordId; name: string; version: string; body: SchemaBody }

/** Request the indexer's schemas and verify them: signature, author, format. */
export async function fetchIndexerSchemas(channel: Channel, keys: KeyPair, indexer: Did): Promise<IndexerSchema[]> {
  const res = await request(channel, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_SCHEMAS, body: null }), MT_INDEXER_SCHEMA_LIST);
  const out: IndexerSchema[] = [];
  for (const r of (res.body as unknown as { schemas: SignedRecord[] }).schemas ?? []) {
    const v = verifyRecord(r);
    if (!v.ok || r.author !== indexer || r.type !== RT_SCHEMA) throw new Error('the indexer sent an invalid schema');
    const body = r.body as unknown as SchemaBody;
    const e = schemaErrors(body);
    if (e.length) throw new Error(`schema ${body.name}: ${e.join('; ')}`);
    const id = schemaId(body);
    if (!out.some(s => s.id === id)) out.push({ id, name: body.name, version: body.version, body });
  }
  return out;
}

// ---------- schemas at the participant itself ----------

/** The schemas a participant writes its records by — from the participant itself (for an agent without an indexer). Response body: { schemas: SchemaBody[] }. */
export const MT_SCHEMAS_GET = 'accord.schemas.get';
export const MT_SCHEMAS = 'accord.schemas';

/** Get a participant's schemas. The schema id is the hash of its body, so a schema cannot be substituted under someone else's id. */
export async function fetchParticipantSchemas(channel: Channel, keys: KeyPair, participant: Did): Promise<IndexerSchema[]> {
  const res = await request(channel, keys, createEnvelope(keys, { to: participant, type: MT_SCHEMAS_GET, body: null }), MT_SCHEMAS);
  const out: IndexerSchema[] = [];
  for (const body of (res.body as unknown as { schemas?: SchemaBody[] }).schemas ?? []) {
    const e = schemaErrors(body);
    if (e.length) throw new Error(`schema ${(body as { name?: string })?.name}: ${e.join('; ')}`);
    const id = schemaId(body);
    if (!out.some(s => s.id === id)) out.push({ id, name: body.name, version: body.version, body });
  }
  return out;
}

/** Report a fork in an author's journal to the indexer (02 §Fork). The indexer verifies the proof itself. */
export async function reportFork(channel: Channel, keys: KeyPair, indexer: Did, proof: import('./log.ts').ForkProof): Promise<void> {
  await request(channel, keys, createEnvelope(keys, { to: indexer, type: MT_INDEXER_FORK, body: proof as never }), MT_INDEXER_FORK_ACCEPTED);
}
