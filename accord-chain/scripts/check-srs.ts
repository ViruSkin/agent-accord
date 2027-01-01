// Check the common parameters of the proofs (srs/) by mathematics, not by a hash: they are the powers of one secret, P₀ = G₁, Pᵢ = τⁱ·G₁, and the
// second file is τ·G₂. With random rᵢ: e(Σ rᵢ·Pᵢ₊₁, G₂) = e(Σ rᵢ·Pᵢ, τ·G₂). That nobody knows τ is a matter of the ceremony (Aztec Ignition, 176
// participants: one honest one is enough); compare τ·G₂ with the one published there. About a minute. Run: bun run check-srs
import { bn254 } from '@noble/curves/bn254.js';
import { pippenger } from '@noble/curves/abstract/curve.js';
import { srsFiles } from '../src/srs.ts';

const { g1, g2 } = srsFiles(), G1 = bn254.G1.Point, G2 = bn254.G2.Point, { Fp, Fp12 } = bn254.fields;
const big = (u: Uint8Array) => BigInt('0x' + Buffer.from(u).toString('hex')), at = (b: Uint8Array, i: number) => big(b.subarray(i * 32, i * 32 + 32));
const n = g1.length / 32, points = Array.from({ length: n }, (_, i) => {
  // 32 bytes of a point: the top bit — whether y is odd, the rest — x
  const raw = at(g1, i), x = raw & ((1n << 255n) - 1n), y = Fp.sqrt(Fp.add(Fp.mul(Fp.sqr(x), x), 3n));
  return G1.fromAffine({ x, y: (y & 1n) === raw >> 255n ? y : Fp.neg(y) });
});
const tau = G2.fromAffine({ x: { c0: at(g2, 0), c1: at(g2, 1) }, y: { c0: at(g2, 2), c1: at(g2, 3) } });
tau.assertValidity();
const r = Array.from({ length: n - 1 }, () => big(crypto.getRandomValues(new Uint8Array(16))) + 1n);
const ok = points[0]!.equals(G1.BASE) && Fp12.eql(bn254.pairing(pippenger(G1, points.slice(1), r), G2.BASE), bn254.pairing(pippenger(G1, points.slice(0, -1), r), tau));
console.log(`${n} points: ${ok ? 'the powers of one secret' : 'WRONG'}`);
process.exit(ok ? 0 : 1);
