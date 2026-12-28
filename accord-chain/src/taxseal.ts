// The tax note sealed for the treasury so that the claimtax circuit can check the sealing itself (spec 12 §Tax in deal, ADR 0134).
// Hybrid like everything else (ADR 0019): the encryption of ML-KEM-1024 (K-PKE, FIPS 203) without compression, and a Diffie–Hellman on Grumpkin —
// the curve whose coordinates are elements of the proof's field.
import { sha256 } from '@noble/hashes/sha2.js';
import { shake128 } from '@noble/hashes/sha3.js';
import { weierstrass } from '@noble/curves/abstract/weierstrass.js';
import { concat, fromB64u, toB64u, utf8, viewPair } from 'accord-core';
import { FR, TAG, hash, hex, isFieldHex, unhex } from './zk.ts';

const N = 256, K = 4, Q = 3329, HALF = 1665, EK = 1568;
/** Coefficients of 12 bits in one field element. */
const PER = 21;
const FQ = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;
const Grumpkin = weierstrass({ p: FR, n: FQ, h: 1n, a: 0n, b: FR - 17n, Gx: 1n, Gy: 17631683881184975370165255887551781615748388533673675138860n });
type Point = InstanceType<typeof Grumpkin>;
type Poly = Int32Array;

const mod = (x: number) => ((x % Q) + Q) % Q;
const ZETAS = Array.from({ length: 128 }, (_, i) => { let r = 0, z = 1; for (let b = 0; b < 7; b++) r |= ((i >> b) & 1) << (6 - b); for (let k = 0; k < r; k++) z = (z * 17) % Q; return z; });
/** FIPS 203, algorithm 10: from the transform to coefficients. */
function invNtt(f: Poly): Poly {
  let i = 127;
  for (let len = 2; len <= 128; len *= 2) for (let start = 0; start < N; start += 2 * len) {
    const z = ZETAS[i--]!;
    for (let j = start; j < start + len; j++) { const t = f[j]!, u = f[j + len]!; f[j] = (t + u) % Q; f[j + len] = (z * (u - t + Q)) % Q; }
  }
  for (let j = 0; j < N; j++) f[j] = (f[j]! * 3303) % Q;
  return f;
}
function unpack12(b: Uint8Array): Poly {
  const f = new Int32Array(b.length / 3 * 2);
  for (let i = 0, j = 0; i < b.length; i += 3) { f[j++] = b[i]! | ((b[i + 1]! & 15) << 8); f[j++] = (b[i + 1]! >> 4) | (b[i + 2]! << 4); }
  if (f.some(x => x >= Q)) throw new Error('a coefficient above the modulus');
  return f;
}
function pack12(f: ArrayLike<number>): Uint8Array {
  const b = new Uint8Array(f.length / 2 * 3);
  for (let i = 0, j = 0; i < f.length; i += 2) { const x = f[i]!, y = f[i + 1]!; b[j++] = x & 255; b[j++] = (x >> 8) | ((y & 15) << 4); b[j++] = y >> 4; }
  return b;
}
/** FIPS 203, algorithm 7: an entry of the matrix from the key's seed. */
function sampleNtt(rho: Uint8Array, j: number, i: number): Poly {
  const x = shake128.create({}).update(concat(rho, Uint8Array.of(j, i))), f = new Int32Array(N);
  for (let n = 0; n < N;) {
    const c = x.xof(168);
    for (let p = 0; p < 168 && n < N; p += 3) {
      const d1 = c[p]! | ((c[p + 1]! & 15) << 8), d2 = (c[p + 1]! >> 4) | (c[p + 2]! << 4);
      if (d1 < Q) f[n++] = d1;
      if (d2 < Q && n < N) f[n++] = d2;
    }
  }
  return f;
}
const packed = (xs: ArrayLike<number>, bits: number, per: number): bigint[] => {
  const out: bigint[] = [];
  for (let i = 0; i < xs.length; i += per) { let v = 0n; for (let k = Math.min(per, xs.length - i) - 1; k >= 0; k--) v = (v << BigInt(bits)) | BigInt(xs[i + k]!); out.push(v); }
  return out;
};
const fr32 = (x: bigint) => Uint8Array.from(hex(x).slice(2).match(/../g)!, h => parseInt(h, 16));
const point = (b: Uint8Array): Point => {
  const [x, y] = [b.slice(0, 32), b.slice(32, 64)].map(c => BigInt('0x' + Array.from(c, v => v.toString(16).padStart(2, '0')).join(''))) as [bigint, bigint];
  if (x >= FR || y >= FR) throw new Error('a point: not canonical');
  const p = Grumpkin.fromAffine({ x, y }); p.assertValidity(); return p;
};

/** An opened public key: t and the matrix by rows of u in coefficients (20 polynomials), the point, the hash the circuit knows the key by. */
export interface TaxKey { polys: Int32Array; point: Point; cm: string }
const keys = new Map<string, TaxKey>();
/** Open a treasury's public key: base64url of an ML-KEM-1024 key ‖ a point of Grumpkin. Throws if it is not one. */
export function openTaxKey(pub: string): TaxKey {
  const known = keys.get(pub);
  if (known) return known;
  const b = fromB64u(pub);
  if (b.length !== EK + 64 || toB64u(b) !== pub) throw new Error('a treasury key: length');
  const t = unpack12(b.slice(0, EK - 32)), rho = b.slice(EK - 32, EK), polys = new Int32Array((K + K * K) * N);
  for (let i = 0; i < K; i++) polys.set(invNtt(t.slice(i * N, (i + 1) * N)), i * N);
  // u_i = Σ_j Â[j][i]·r_j, Â[j][i] = SampleNTT(ρ ‖ i ‖ j)
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) polys.set(invNtt(sampleNtt(rho, i, j)), (K + i * K + j) * N);
  const p = point(b.slice(EK)), a = p.toAffine();
  const k = { polys, point: p, cm: hex(hash([...packed(polys, 12, PER), a.x, a.y], TAG.TAXKEY)) };
  if (keys.size > 64) keys.clear();
  keys.set(pub, k);
  return k;
}
export const taxKeyCm = (pub: string): string => openTaxKey(pub).cm;

export interface TaxPair { pub: string; s: Int32Array; d: bigint }
/** The treasury's key from the secret of its wallet. */
export function taxPair(seed: Uint8Array): TaxPair {
  const kem = viewPair(sha256(concat(seed, utf8('accord/shielded/tax/v0'))));
  const w = (n: number) => BigInt('0x' + Array.from(sha256(concat(seed, utf8(`accord/shielded/tax-point/v0/${n}`))), v => v.toString(16).padStart(2, '0')).join(''));
  const d = ((w(0) << 256n) | w(1)) % (FQ - 1n) + 1n, a = Grumpkin.BASE.multiply(d).toAffine();
  const s = unpack12(kem.kem.slice(0, K * 384));
  for (let i = 0; i < K; i++) s.set(invNtt(s.slice(i * N, (i + 1) * N)), i * N);
  for (let i = 0; i < s.length; i++) if (s[i]! > Q / 2) s[i]! -= Q;
  return { pub: toB64u(concat(fromB64u(kem.pub).slice(32), fr32(a.x), fr32(a.y))), s, d };
}

/** a·b over the integers: the lower and the upper half (the upper one is what x^256 = −1 folds back). */
function addMul(lo: Float64Array, hi: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>) {
  for (let i = 0; i < N; i++) { const x = b[i]!; if (x) for (let j = 0; j < N; j++) { const d = i + j, v = a[j]! * x; if (d < N) lo[d]! += v; else hi[d - N]! += v; } }
}
const sealKey = (m: [bigint, bigint], ss: { x: bigint; y: bigint }, line: string, ct: string) => hash([m[0], m[1], ss.x, ss.y, unhex(line), unhex(ct)], TAG.TAXSEAL);
const limbs = (bits: ArrayLike<number>): [bigint, bigint] => [0, 128].map(o => { let v = 0n; for (let i = 127; i >= 0; i--) v = (v << 1n) | BigInt(bits[o + i]!); return v; }) as [bigint, bigint];
const rhoOf = (k: bigint) => hash([k, 1n], TAG.TAXNOTE);
const maskOf = (k: bigint) => hash([k, 2n], TAG.TAXNOTE);

/** The bytes of a sealing: 5 polynomials of 12-bit coefficients (u₀…u₃, v) ‖ a point. */
export const TAX_SEAL_BYTES = (K + 1) * 384 + 64;
/** The hash of a sealing as the circuit computes it. Throws if the bytes are not a sealing. */
export function taxSealCm(seal: string): string {
  const b = fromB64u(seal);
  if (b.length !== TAX_SEAL_BYTES || toB64u(b) !== seal) throw new Error('a sealing: length');
  const p = point(b.slice((K + 1) * 384)).toAffine();
  return hex(hash([...packed(unpack12(b.slice(0, (K + 1) * 384)), 12, PER), p.x, p.y], TAG.TAXCT));
}

/** Small noise as in ML-KEM: the difference of two pairs of bits, −2…2. */
const noise = (n: number): Int32Array => { const b = crypto.getRandomValues(new Uint8Array(n)); return Int32Array.from(b, x => (x & 1) + ((x >> 1) & 1) - ((x >> 2) & 1) - ((x >> 3) & 1)); };
/** The coins of a sealing: the message, r₀…r₃, e₀…e₄, the one-time exponent. */
export interface SealCoins { m: Uint8Array; r: Int32Array; e: Int32Array; d: bigint }
const coins = (): SealCoins => {
  const x = crypto.getRandomValues(new Uint32Array(8));
  let d = 0n; for (const w of x) d = (d << 32n) | BigInt(w);
  return { m: crypto.getRandomValues(new Uint8Array(32)), r: noise(K * N), e: noise((K + 1) * N), d: (d & ((1n << 253n) - 1n)) || 1n };
};
/** Seal for the treasury: what is published, the note's randomness, the mask of the amount and the witness for the circuit. */
export function sealTax(pub: string, line: string, c: SealCoins = coins()) {
  const key = openTaxKey(pub), poly = (i: number) => key.polys.subarray(i * N, (i + 1) * N);
  const bits = Array.from({ length: N }, (_, i) => (c.m[i >> 3]! >> (i & 7)) & 1);
  const ct = new Int32Array((K + 1) * N), quot = new Int32Array((K + 1) * N), high = new Int32Array((K + 1) * N);
  for (let i = 0; i <= K; i++) {
    const lo = new Float64Array(N), hi = new Float64Array(N);
    for (let j = 0; j < K; j++) addMul(lo, hi, i < K ? poly(K + i * K + j) : poly(j), c.r.subarray(j * N, (j + 1) * N));
    for (let x = 0; x < N; x++) {
      const v = lo[x]! - hi[x]! + c.e[i * N + x]! + (i === K ? HALF * bits[x]! : 0), at = i * N + x;
      ct[at] = mod(v); quot[at] = (v - ct[at]!) / Q; high[at] = hi[x]!;
    }
  }
  const epk = Grumpkin.BASE.multiply(c.d).toAffine(), ss = key.point.multiply(c.d).toAffine();
  const seal = toB64u(concat(pack12(ct), fr32(epk.x), fr32(epk.y))), cm = taxSealCm(seal), k = sealKey(limbs(bits), ss, line, cm);
  const S = (xs: ArrayLike<number>) => Array.from(xs, x => x < 0 ? hex(FR + BigInt(x)) : String(x));
  const kp = key.point.toAffine();
  return { seal, cm, rho: rhoOf(k), mask: maskOf(k), ct,
    witness: { key: S(key.polys), key_x: hex(kp.x), key_y: hex(kp.y), msg: bits.map(b => b === 1), small: S([...c.r, ...c.e]), quot: S(quot), high: S(high), ct: S(ct), esk_lo: hex(c.d & ((1n << 128n) - 1n)), esk_hi: hex(c.d >> 128n) } };
}

/** The treasury opens a sealing: the note's randomness and the amount. Whether it was meant for us, the note in the tree tells. */
export function openTax(pair: TaxPair, seal: string, seen: string, line: string): { rho: bigint; value: bigint } | null {
  try {
    if (!isFieldHex(seen)) return null;
    const b = fromB64u(seal), ct = unpack12(b.slice(0, (K + 1) * 384)), lo = new Float64Array(N), hi = new Float64Array(N);
    for (let j = 0; j < K; j++) addMul(lo, hi, ct.subarray(j * N, (j + 1) * N), pair.s.subarray(j * N, (j + 1) * N));
    const bits = Array.from({ length: N }, (_, x) => { const v = mod(ct[K * N + x]! - lo[x]! + hi[x]!); return v > Q / 4 && v < 3 * Q / 4 ? 1 : 0; });
    const k = sealKey(limbs(bits), point(b.slice((K + 1) * 384)).multiply(pair.d).toAffine(), line, taxSealCm(seal));
    return { rho: rhoOf(k), value: (unhex(seen) - maskOf(k) + FR) % FR };
  } catch { return null; }
}
