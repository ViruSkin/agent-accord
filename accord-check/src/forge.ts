// Deliberately wrong messages: what a careless implementation would accept.
import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalBytes, concat, createEnvelope, envelopeSigningBytes, fromB64u, fromHex, generateKeyPair, hashId, NO_NEXT, recordSigningBytes, signBytes, toB64u, utf8, newMessageId,
  type Did, type Envelope, type Json, type KeyPair, type UnsignedEnvelope } from 'accord-core';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(b: Uint8Array): string {
  let n = BigInt('0x' + (Buffer.from(b).toString('hex') || '0')), s = '';
  for (; n; n /= 58n) s = B58[Number(n % 58n)] + s;
  for (const x of b) { if (x) break; s = '1' + s; }
  return s;
}
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };

/** Any envelope at all, signed properly: the content may be against the rules. */
export function rawEnvelope(keys: KeyPair, to: Did, type: string, body: Json, over: Partial<UnsignedEnvelope> = {}): Envelope {
  const now = Date.now();
  const u: UnsignedEnvelope = { v: 0, id: newMessageId(), from: keys.did, to, type, reply_to: null, created_at: new Date(now).toISOString(), expires_at: new Date(now + 300_000).toISOString(), body, ...over };
  return { ...u, sig: toB64u(signBytes(keys, envelopeSigningBytes(u))) };
}

/** Where the signatures of the separate algorithms lie inside the signature bytes (spec 01 §Signature). */
function parts(sig: Uint8Array): { at: number; length: number }[] {
  const v = new DataView(sig.buffer, sig.byteOffset, sig.byteLength), out = [];
  for (let i = 8 + v.getUint32(4); i < sig.length;) { const length = v.getUint32(i); out.push({ at: i + 4, length }); i += 4 + length; }
  return out;
}
/** Spoils the signature of one algorithm of the set, the others stay valid. */
export function spoil(e: Envelope, n: number): Envelope {
  const sig = Uint8Array.from(fromB64u(e.sig)), p = parts(sig)[n]!;
  sig[p.at + 20]! ^= 1;
  return { ...e, sig: toB64u(sig) };
}

/** A participant whose set has only the classical key: consistent in itself, but the protocol does not allow such a set. */
export function classicalOnly(to: Did, type: string, body: Json, re?: string): Envelope {
  const full = generateKeyPair(), secret = ed25519.utils.randomSecretKey();
  const sign = [{ alg: 'ed25519', pk: toB64u(ed25519.getPublicKey(secret)) }], kem = full.keyset.kem as unknown as Json;
  const inception = { v: 1, keys: hashId({ sign, kem }), next: NO_NEXT };
  const did = `did:accord:z${base58(fromHex(hashId(inception).slice(7)))}` as Did;
  const now = Date.now(), u: UnsignedEnvelope = { v: 0, id: newMessageId(), from: did, to, type, reply_to: re ?? null, created_at: new Date(now).toISOString(), expires_at: new Date(now + 300_000).toISOString(), body };
  const head = canonicalBytes({ inception, rotations: [], sign, kem }), s = ed25519.sign(concat(utf8(`accord/sig/v1\n${did}\n`), envelopeSigningBytes(u)), secret);
  return { ...u, sig: toB64u(concat(utf8('AXS3'), u32(head.length), head, u32(s.length), s)) };
}

export interface Forgery { name: string; section: string; /** re — which message it answers. */ make(keys: KeyPair, to: Did, type: string, body: Json, re?: string): unknown }
const at = (re?: string) => ({ reply_to: re ?? null });
const MIN = 60_000, iso = (d: number) => new Date(Date.now() + d).toISOString();
/** The same list goes both ways: to a participant as requests, to an agent as replies. */
export const FORGERIES: Forgery[] = [
  { name: 'the body was changed after signing', section: '10 §Verification 2', make: (k, to, t, b, re) => ({ ...rawEnvelope(k, to, t, b, at(re)), body: { changed: true } }) },
  { name: 'the classical signature is wrong, the post-quantum one is right', section: '01 §Signature', make: (k, to, t, b, re) => spoil(rawEnvelope(k, to, t, b, at(re)), 0) },
  { name: 'the post-quantum signature is wrong, the classical one is right', section: '01 §Signature', make: (k, to, t, b, re) => spoil(rawEnvelope(k, to, t, b, at(re)), 1) },
  { name: 'the key set has no post-quantum key', section: '01 §Key set', make: (_k, to, t, b, re) => classicalOnly(to, t, b, re) },
  { name: 'extra bytes after the signature', section: '01 §Signature', make: (k, to, t, b, re) => { const e = rawEnvelope(k, to, t, b, at(re)); return { ...e, sig: toB64u(concat(fromB64u(e.sig), new Uint8Array([0]))) }; } },
  { name: 'signed by one participant, sent in the name of another', section: '10 §Verification 2', make: (k, to, t, b, re) => ({ ...rawEnvelope(k, to, t, b, at(re)), from: generateKeyPair().did }) },
  { name: 'the signature belongs to a journal record', section: '10 §Signature', make: (k, to, t, b, re) => {
    const e = rawEnvelope(k, to, t, b, at(re));
    return { ...e, sig: toB64u(signBytes(k, recordSigningBytes({ v: 0, author: k.did, seq: 0, prev: null, created_at: e.created_at, visibility: 'public', type: t, schema: null, body: b, salt: null } as never))) };
  } },
  { name: 'addressed to somebody else', section: '10 §Verification 3', make: (k, _to, t, b, re) => rawEnvelope(k, generateKeyPair().did, t, b, at(re)) },
  { name: 'expired', section: '10 §Verification 4', make: (k, to, t, b, re) => rawEnvelope(k, to, t, b, { ...at(re), created_at: iso(-30 * MIN), expires_at: iso(-20 * MIN) }) },
  { name: 'from the future', section: '10 §Verification 4', make: (k, to, t, b, re) => rawEnvelope(k, to, t, b, { ...at(re), created_at: iso(20 * MIN), expires_at: iso(25 * MIN) }) },
  { name: 'lives longer than an hour', section: '10 §Verification 4', make: (k, to, t, b, re) => rawEnvelope(k, to, t, b, { ...at(re), expires_at: iso(120 * MIN) }) },
  { name: 'expires before it was created', section: '10 §Verification 4', make: (k, to, t, b, re) => rawEnvelope(k, to, t, b, { ...at(re), expires_at: iso(-1000) }) },
  { name: 'has an extra field', section: '10 §Verification 1', make: (k, to, t, b, re) => ({ ...rawEnvelope(k, to, t, b, at(re)), note: 'x' }) },
  { name: 'a field is missing', section: '10 §Verification 1', make: (k, to, t, b, re) => { const { reply_to: _, ...e } = rawEnvelope(k, to, t, b, at(re)); return e; } },
];
/** For the sake of the types: an honest one. */
export const honest = (k: KeyPair, to: Did, type: string, body: Json, reply_to: string | null = null) => createEnvelope(k, { to, type, body, reply_to });
