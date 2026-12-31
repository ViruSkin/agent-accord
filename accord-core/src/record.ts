// Records. spec: 02
import { canonicalBytes, hashId, HASH_ID_RE, type HashId, type Json, assertAccordJson } from './canonical.ts';
import { isDid, signBytes, signBytesApart, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';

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
  /** Random 16 bytes of a record that is not public: without them its content could be guessed from the header. null — public. */
  salt: string | null;
  sig: string;
}

/**
 * What the author signs: the place in the journal and the hash of the content (ADR 0116). So the header alone proves that the author
 * wrote a record at this place and that it is not public — it is served instead of a private record (log.ts, RedactedRecord).
 */
export interface RecordHeader { v: 0; author: Did; seq: number; prev: RecordId | null; created_at: string; open: boolean; content: HashId }

const FIELDS = ['v', 'author', 'seq', 'prev', 'type', 'schema', 'body', 'visibility', 'created_at', 'salt'] as const;
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SALT_RE = /^[A-Za-z0-9_-]{22}$/;

export const recordHeader = (r: UnsignedRecord & { salt: string | null }): RecordHeader => ({ v: r.v, author: r.author, seq: r.seq, prev: r.prev, created_at: r.created_at,
  open: r.visibility === 'public', content: hashId({ type: r.type, schema: r.schema, body: r.body, visibility: r.visibility, salt: r.salt } as unknown as Json) });
/** The bytes that are signed. */
export const headerSigningBytes = (h: RecordHeader): Uint8Array =>
  concat(utf8(RECORD_SIG_DOMAIN), canonicalBytes({ v: h.v, author: h.author, seq: h.seq, prev: h.prev, created_at: h.created_at, open: h.open, content: h.content }));
export const recordSigningBytes = (r: UnsignedRecord & { salt: string | null }): Uint8Array => headerSigningBytes(recordHeader(r));

/** Record identifier — the hash of the signed header: the same for the record and for its header alone. */
export const headerId = (h: RecordHeader & { sig: string }): RecordId => hashId({ v: h.v, author: h.author, seq: h.seq, prev: h.prev, created_at: h.created_at, open: h.open, content: h.content, sig: h.sig } as unknown as Json);
export const recordId = (r: SignedRecord): RecordId => headerId({ ...recordHeader(r), sig: r.sig });

export interface NewRecord {
  seq: number;
  prev: RecordId | null;
  type: string;
  body: Json;
  schema?: string | null;
  visibility?: Visibility;
  created_at?: string;
  /** For deterministic examples. */
  salt?: string;
}

function unsignedRecord(keys: KeyPair, input: NewRecord) {
  const visibility = input.visibility ?? 'public';
  const unsigned = {
    v: RECORD_VERSION as 0,
    author: keys.did,
    seq: input.seq,
    prev: input.prev,
    type: input.type,
    schema: input.schema ?? null,
    body: input.body,
    visibility,
    created_at: input.created_at ?? new Date().toISOString(),
    salt: visibility === 'public' ? null : input.salt ?? toB64u(crypto.getRandomValues(new Uint8Array(16))),
  };
  const errors = structuralErrors(unsigned, false);
  if (errors.length) throw new TypeError(`invalid record: ${errors.join('; ')}`);
  return unsigned;
}
export function signRecord(keys: KeyPair, input: NewRecord): SignedRecord {
  const u = unsignedRecord(keys, input);
  return { ...u, sig: toB64u(signBytes(keys, recordSigningBytes(u))) };
}
/** The same without holding up the participant while a root key set signs. */
export async function signRecordApart(keys: KeyPair, input: NewRecord): Promise<SignedRecord> {
  const u = unsignedRecord(keys, input);
  return { ...u, sig: toB64u(await signBytesApart(keys, recordSigningBytes(u), true)) };
}

export type VerifyResult = { ok: true; id: RecordId } | { ok: false; errors: string[] };

/** anchored — the record's place in the journal is confirmed by a later record of the author's newer key set (spec 01 §Key rotation). */
export function verifyRecord(r: unknown, o: { anchored?: boolean } = {}): VerifyResult {
  const errors = structuralErrors(r, true);
  if (errors.length) return { ok: false, errors };
  const rec = r as SignedRecord;
  let sig: Uint8Array;
  try { sig = fromB64u(rec.sig); } catch { return { ok: false, errors: ['sig: not base64url'] }; }
  if (!verifyBytes(rec.author, sig, recordSigningBytes(rec), { at: rec.created_at, ...(o.anchored ? { anchored: true } : {}) })) return { ok: false, errors: ['sig: the signature does not match'] };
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
  if (!isTime(o.created_at))
    e.push('created_at: RFC 3339 in UTC, for example 2026-11-23T10:00:00Z');
  const vis = o.visibility;
  const visOk = vis === 'public' || vis === 'private' ||
    (typeof vis === 'object' && vis !== null && !Array.isArray(vis) && Object.keys(vis).length === 1 &&
      Array.isArray((vis as { to?: unknown }).to) && (vis as { to: unknown[] }).to.length > 0 &&
      (vis as { to: unknown[] }).to.every(isDid));
  if (!visOk) e.push('visibility: "public" | "private" | { to: [did, ...] }');
  if (visOk && (vis === 'public' ? o.salt !== null : typeof o.salt !== 'string' || !SALT_RE.test(o.salt))) e.push('salt: 16 bytes in base64url, null for a public record');
  // key rotation is visible to everyone, otherwise a reader would not learn of it and would accept a signature by the
  // previous set (spec 02 §Private records)
  if (o.type === 'accord.keys.rotated' && vis !== 'public') e.push('accord.keys.rotated: public only');
  if (signed && typeof o.sig !== 'string') e.push('sig: a string');
  return e;
}
