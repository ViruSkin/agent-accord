// Records. spec: 02
import { canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json, assertAccordJson } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const RECORD_VERSION = 0;
/** Signature prefix: separates a record's signature from signatures of other objects. */
export const RECORD_SIG_DOMAIN = 'accord/record/v0\n';

export type RecordId = HashId;
export type Visibility = 'public' | 'private' | { to: Did[] };

export interface UnsignedRecord {
  v: 0;
  author: Did;
  seq: number;
  prev: RecordId | null;
  type: string;
  schema: string | null;
  body: Json;
  visibility: Visibility;
  created_at: string;
}

export interface SignedRecord extends UnsignedRecord {
  sig: string; // base64url without padding, 64 bytes
}

const FIELDS = ['v', 'author', 'seq', 'prev', 'type', 'schema', 'body', 'visibility', 'created_at'] as const;
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** The bytes that are signed. */
export function recordSigningBytes(r: UnsignedRecord): Uint8Array {
  const unsigned: Record<string, unknown> = {};
  for (const k of FIELDS) unsigned[k] = r[k];
  return concat(utf8(RECORD_SIG_DOMAIN), canonicalBytes(unsigned));
}

/** Record identifier — the hash of the whole signed record. */
export const recordId = (r: SignedRecord): RecordId => hashId(r);

export interface NewRecord {
  seq: number;
  prev: RecordId | null;
  type: string;
  body: Json;
  schema?: string | null;
  visibility?: Visibility;
  created_at?: string;
}

export function signRecord(keys: KeyPair, input: NewRecord): SignedRecord {
  const unsigned: UnsignedRecord = {
    v: RECORD_VERSION,
    author: keys.did,
    seq: input.seq,
    prev: input.prev,
    type: input.type,
    schema: input.schema ?? null,
    body: input.body,
    visibility: input.visibility ?? 'public',
    created_at: input.created_at ?? new Date().toISOString(),
  };
  const errors = structuralErrors(unsigned, false);
  if (errors.length) throw new TypeError(`invalid record: ${errors.join('; ')}`);
  const sig = toB64u(signBytes(keys, recordSigningBytes(unsigned)));
  return { ...unsigned, sig };
}

export type VerifyResult = { ok: true; id: RecordId } | { ok: false; errors: string[] };

export function verifyRecord(r: unknown): VerifyResult {
  const errors = structuralErrors(r, true);
  if (errors.length) return { ok: false, errors };
  const rec = r as SignedRecord;
  let sig: Uint8Array;
  try { sig = fromB64u(rec.sig); } catch { return { ok: false, errors: ['sig: not base64url'] }; }
  if (!verifyBytes(rec.author, sig, recordSigningBytes(rec), { at: rec.created_at })) return { ok: false, errors: ['sig: the signature does not match'] };
  return { ok: true, id: recordId(rec) };
}

function structuralErrors(r: unknown, signed: boolean): string[] {
  const e: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return ['the record must be an object'];
  const o = r as Record<string, unknown>;
  const allowed = new Set<string>([...FIELDS, ...(signed ? ['sig'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) e.push(`${k}: extra field`);
  for (const k of allowed) if (!(k in o)) e.push(`${k}: missing`);
  if (e.length) return e;

  if (o.v !== RECORD_VERSION) e.push(`v: expected ${RECORD_VERSION}`);
  if (!isDid(o.author)) e.push('author: not a did:accord');
  if (!Number.isSafeInteger(o.seq) || (o.seq as number) < 0) e.push('seq: an integer ≥ 0');
  if (o.seq === 0 && o.prev !== null) e.push('prev: must be null for the first record of a journal');
  if (o.seq !== 0 && (typeof o.prev !== 'string' || !HASH_ID_RE.test(o.prev))) e.push('prev: expected sha256:<hex>');
  if (typeof o.type !== 'string' || !TYPE_RE.test(o.type)) e.push('type: a string of [a-z0-9._-]');
  if (o.schema !== null && (typeof o.schema !== 'string' || o.schema.length === 0)) e.push('schema: a string or null');
  try { assertAccordJson(o.body, 'body'); } catch (err) { e.push((err as Error).message); }
  if (typeof o.created_at !== 'string' || !TIME_RE.test(o.created_at) || Number.isNaN(Date.parse(o.created_at)))
    e.push('created_at: RFC 3339 in UTC, for example 2026-11-23T10:00:00Z');
  const vis = o.visibility;
  const visOk = vis === 'public' || vis === 'private' ||
    (typeof vis === 'object' && vis !== null && !Array.isArray(vis) && Object.keys(vis).length === 1 &&
      Array.isArray((vis as { to?: unknown }).to) && (vis as { to: unknown[] }).to.length > 0 &&
      (vis as { to: unknown[] }).to.every(isDid));
  if (!visOk) e.push('visibility: "public" | "private" | { to: [did, ...] }');
  // key rotation is visible to everyone, otherwise a reader would not learn of it and would accept a signature by the
  // previous set (spec 02 §Private records)
  if (o.type === 'accord.keys.rotated' && vis !== 'public') e.push('accord.keys.rotated: public only');
  if (signed && typeof o.sig !== 'string') e.push('sig: a string');
  return e;
}
