// One-time hash-based signature: LM-OTS with SHA-256, n = 32, w = 8 (RFC 8554 §4, NIST SP 800-208). It signs key rotations
// (spec 01 §Key rotation): 1140 bytes whatever keys the set has, and its strength is that of SHA-256 alone — the same hash that
// makes the did. ONE key signs ONE message: a second signature by the same key lets others forge a third.
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { concat, utf8 } from './bytes.ts';

const TYPE = Uint8Array.of(0, 0, 0, 4);          // LMOTS_SHA256_N32_W8
const P = 34, N = 32;
const D_PBLC = Uint8Array.of(0x80, 0x80), D_MESG = Uint8Array.of(0x81, 0x81);
export const OTS_SIG_BYTES = 16 + 4 + N + P * N;
const u16 = (n: number) => Uint8Array.of(n >> 8, n & 255);

/** Digits of the message hash and the checksum: a larger digit in one place means a smaller one in another. */
function digits(q: Uint8Array): Uint8Array {
  let sum = 0;
  for (const b of q) sum += 255 - b;
  return concat(q, u16(sum));
}
/** Hash chain i from step `from` to step `to`. */
function chain(id: Uint8Array, i: number, x: Uint8Array, from: number, to: number): Uint8Array {
  for (let j = from; j < to; j++) x = sha256(concat(id, u16(i), Uint8Array.of(j), x));
  return x;
}
// id = I ‖ u32(q): the key identifier and the leaf number (always 0 here, in the RFC test vector — not)
const publicOf = (id: Uint8Array, ends: Uint8Array[]) => sha256(concat(id, D_PBLC, ...ends));

const idOf = (secret: Uint8Array) => concat(hkdf(sha256, secret, undefined, utf8('accord/ots/v1 id'), 16), new Uint8Array(4));
const xs = (secret: Uint8Array) => { const all = hkdf(sha256, secret, undefined, utf8('accord/ots/v1 x'), P * N); return Array.from({ length: P }, (_, i) => all.subarray(i * N, (i + 1) * N)); };

/** Public value of the one-time key: 32 bytes. */
export function otsPublic(secret: Uint8Array): Uint8Array {
  const id = idOf(secret);
  return publicOf(id, xs(secret).map((x, i) => chain(id, i, x, 0, 255)));
}
/** Sign one message. The bytes: I (16) ‖ type (4) ‖ C (32) ‖ y[0..33] (32 each). */
export function otsSign(secret: Uint8Array, msg: Uint8Array): Uint8Array {
  const id = idOf(secret), c = crypto.getRandomValues(new Uint8Array(N));
  const a = digits(sha256(concat(id, D_MESG, c, msg)));
  return concat(id.subarray(0, 16), TYPE, c, ...xs(secret).map((x, i) => chain(id, i, x, 0, a[i]!)));
}
/** The public value a signature leads to (null — not a signature): the signature is valid if it is the expected one. */
export function otsRecover(sig: Uint8Array, msg: Uint8Array): Uint8Array | null {
  if (sig.length !== OTS_SIG_BYTES) return null;
  return lmotsCandidate(sig.subarray(0, 16), 0, sig.subarray(16), msg);
}
/** RFC 8554 algorithm 4b; exported for its test vector. */
export function lmotsCandidate(I: Uint8Array, q: number, s: Uint8Array, msg: Uint8Array): Uint8Array | null {
  if (s.length !== 4 + N + P * N || !TYPE.every((b, i) => s[i] === b)) return null;
  const id = concat(I, Uint8Array.of(q >>> 24, (q >>> 16) & 255, (q >>> 8) & 255, q & 255));
  const a = digits(sha256(concat(id, D_MESG, s.subarray(4, 4 + N), msg)));
  return publicOf(id, Array.from({ length: P }, (_, i) => chain(id, i, s.subarray(36 + i * N, 36 + (i + 1) * N), a[i]!, 255)));
}
