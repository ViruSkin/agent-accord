// The tax note sealed for the treasury inside the claimtax proof (spec 12 §Tax in deal, ADR 0134).
import { describe, expect, test, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(60_000);
import { readFileSync } from 'node:fs';
import { Noir } from '@noir-lang/noir_js';
import { sha256 } from '@noble/hashes/sha2.js';
import { sha3_256, sha3_512, shake256 } from '@noble/hashes/sha3.js';
import { concat, fromB64u, toB64u } from 'accord-core';
import { kindField, taxOf, taxTerms, taxTermsCm, type TaxTerms, FR, assetField, claimTaxPublic, hex, lineCommitment, lineRho, lineSeen, noteCommitment, openTax, openTaxKey, proveWith, sealTax, taxCommitment, taxKeyCm, taxPair, taxSealCm, taxTable, unhex,
  type ClaimTaxInputs, type TaxRow } from '../src/index.ts';

const noir = new Noir(JSON.parse(readFileSync(new URL('../circuits/claimtax/target/claimtax.json', import.meta.url), 'utf8')));
const ours = taxPair(new Uint8Array(32).fill(7)), other = taxPair(new Uint8Array(32).fill(8));
const row = (currency: string, bp: number, pub: string, owner: bigint): TaxRow & { key: string } => ({ currency, rates: [{ kind: 'standard', bp }, { kind: 'reduced', bp: 500 }, { kind: 'zero', bp: 0 }], owner: hex(owner), key: pub, key_cm: taxKeyCm(pub) });
const rows = [row('THB', 700, other.pub, 5n), row('EUR', 2000, ours.pub, 6n)];
/** A claim of 10 000 in a currency; what is sealed and for whom may be changed. */
function claim(o: { currency?: string; mode?: 0 | 1; pub?: string; rows?: typeof rows; terms?: TaxTerms } = {}) {
  const table = o.rows ?? rows, asset = assetField(o.currency ?? 'EUR'), rate = table.find(r => r.currency === (o.currency ?? 'EUR')), blind = 11n, cap = 10_000, mode = o.mode ?? 0;
  const cm = hex(lineCommitment(BigInt(cap), asset, 3n, 0, 1n, 2n, blind)), pay = mode ? 0 : cap, terms = o.terms ?? taxTerms('standard'), tax = taxOf(pay, rate?.rates ?? [], terms.parts).reduce((s, p) => s + p.tax, 0), rest = cap - pay;
  const s = sealTax(o.pub ?? (rate ?? table[0])?.key ?? ours.pub, cm), t = taxTable(table);
  const pub: ClaimTaxInputs = { escrow: hex(3n), index: 0, line_cm: cm, mode, src_cm: hex(0n), cm_pay: hex(noteCommitment(BigInt(pay - tax), asset, 1n, lineRho(hex(blind), cm, 1))),
    cm_rest: hex(noteCommitment(BigInt(rest), asset, 2n, lineRho(hex(blind), cm, 2))), tax_cm: hex(taxCommitment(table)), tax_terms: taxTermsCm(terms), cm_tax: hex(noteCommitment(BigInt(tax), asset, rate ? unhex(rate.owner) : 0n, s.rho)),
    tax_ct: s.cm, tax_seen: hex((BigInt(tax) + s.mask) % FR), drawn: 0, pay_seen: lineSeen(pay - tax, hex(blind), cm, 1), rest_seen: lineSeen(rest, hex(blind), cm, 2) };
  const w = { cap: String(cap), asset: hex(asset), recipient: hex(1n), payer: hex(2n), blind: hex(blind), src_value: '0', src_blind: hex(0n), rho_pay: hex(lineRho(hex(blind), cm, 1)), rho_rest: hex(lineRho(hex(blind), cm, 2)),
    tax_assets: t.assets.map(hex), tax_kinds: t.kinds.map(k => k.map(hex)), tax_bps: t.bps.map(b => b.map(String)), part_salt: terms.salt,
    part_kinds: [0, 1, 2, 3].map(i => terms.parts[i] ? hex(kindField(terms.parts[i]!.kind)) : hex(0n)), part_shares: [0, 1, 2, 3].map(i => String(terms.parts[i]?.share ?? 0)), tax_owners: t.owners.map(hex), tax_keys: t.keys.map(hex), ...s.witness, ...pub, index: '0', mode: String(mode), drawn: '0', binding: hex(1n) } as Record<string, any>;
  return { s, pub, w, cm, tax, asset, terms };
}
const passes = (w: Record<string, any>) => noir.execute(w as never).then(() => true, () => false);
const with_ = (xs: string[], i: number, f: (x: bigint) => bigint) => xs.map((x, k) => k === i ? hex((f(BigInt(x)) + FR) % FR) : x);

describe('the sealing of a tax note', () => {
  test('the lattice part is the encryption of ML-KEM-1024 (FIPS 203): the same ciphertext as an independent implementation gives', () => {
    const m = new Uint8Array(32).fill(9), coin = sha3_512(concat(m, sha3_256(fromB64u(ours.pub).slice(0, 1568)))).slice(32);
    const noise = Array.from({ length: 9 }, (_, n) => { const b = shake256(concat(coin, Uint8Array.of(n)), { dkLen: 128 });
      return Array.from({ length: 256 }, (_, i) => { const x = (b[i >> 1]! >> (4 * (i & 1))) & 15; return (x & 1) + ((x >> 1) & 1) - ((x >> 2) & 1) - ((x >> 3) & 1); }); }).flat();
    const s = sealTax(ours.pub, hex(1n), { m, r: Int32Array.from(noise.slice(0, 1024)), e: Int32Array.from(noise.slice(1024)), d: 5n });
    const c = new Uint8Array(1568); let at = 0;
    s.ct.forEach((x, i) => { const d = i < 1024 ? 11 : 5, y = Math.floor((x * 2 ** d + 1664) / 3329) % 2 ** d; for (let b = 0; b < d; b++, at++) c[at >> 3]! |= ((y >> b) & 1) << (at & 7); });
    expect(Buffer.from(sha256(c)).toString('hex')).toBe('727b22c9c6bcb6c7d7bbaebbafb77f39ea0969811b7de509cb15d6b59adca33f');
  });

  test('the treasury reads the amount and the randomness; another one does not; spoiled bytes are refused', () => {
    for (let i = 0; i < 20; i++) {
      const c = claim(), o = openTax(ours, c.s.seal, c.pub.tax_seen, c.cm)!;
      expect(o.value).toBe(2_000n);
      expect(hex(noteCommitment(o.value, c.asset, 6n, o.rho))).toBe(c.pub.cm_tax);
      expect(openTax(other, c.s.seal, c.pub.tax_seen, c.cm)?.rho === o.rho).toBe(false);
    }
    const b = fromB64u(claim().s.seal);
    expect(() => taxSealCm(toB64u(b.slice(1)))).toThrow();
    expect(() => taxSealCm(toB64u(b.map((x, i) => i < 2 ? 255 : x)))).toThrow(/modulus/);
    expect(() => taxSealCm(toB64u(b.map((x, i) => i === b.length - 1 ? x ^ 1 : x)))).toThrow();
    expect(() => openTaxKey(toB64u(fromB64u(ours.pub).fill(0, 1568)))).toThrow();
  });

  test('the proof accepts an honest claim: a taxed one, a refund, a currency without a rate, a network without rates', async () => {
    for (const c of [claim(), claim({ mode: 1 }), claim({ currency: 'USD' }), claim({ rows: [] })]) expect(await passes(c.w)).toBe(true);
    const usd = claim({ currency: 'USD' });
    expect(openTax(other, usd.s.seal, usd.pub.tax_seen, usd.cm)!.value).toBe(0n);
  });

  test('and refuses everything the treasury could not read', async () => {
    const c = claim(), w = c.w, bad = async (x: Record<string, unknown>) => expect(await passes({ ...w, ...x })).toBe(false);
    await bad({ ...claim({ pub: other.pub }).w });                                             // sealed for another key
    await bad({ tax_seen: hex(unhex(c.pub.tax_seen) + 1n) });                                  // another amount under the mask
    await bad({ cm_tax: hex(noteCommitment(BigInt(c.tax), c.asset, 6n, 12345n)) });            // a randomness of one's own
    await bad({ msg: w.msg.map((b: boolean, i: number) => i === 3 ? !b : b) });
    // one coefficient of the ciphertext spoiled, with its hash made to match
    const b = fromB64u(c.s.seal); b[0] = b[0]! ^ 1;
    const seal = toB64u(b), ct = with_(w.ct, 0, () => BigInt(b[0]! | ((b[1]! & 15) << 8)));
    await bad({ ct, tax_ct: taxSealCm(seal) });
    await bad({ ct, tax_ct: taxSealCm(seal), small: with_(w.small, 1024, x => x + BigInt(ct[0]!) - BigInt(w.ct[0])) });   // the difference moved into the noise: then the secret is another one
    await bad({ small: with_(w.small, 0, () => 3n) });
    await bad({ quot: with_(w.quot, 0, x => x + 1n) });
    await bad({ high: with_(w.high, 0, x => x + 1n) });
    await bad({ key: with_(w.key, 0, x => x + 1n) });
    await bad({ esk_lo: hex(unhex(w.esk_lo) ^ 1n) });
    await bad({ esk_lo: hex(0n), esk_hi: hex(0n) });
  });

  test('parts of a payout are taxed each at its own rate (ADR 0135); a kind that is not in the table — at the ordinary one', async () => {
    const basket = claim({ terms: taxTerms([{ kind: 'standard', share: 5_000 }, { kind: 'reduced', share: 3_000 }, { kind: 'zero', share: 1_000 }, { kind: 'made-up', share: 1_000 }]) });
    expect(basket.tax).toBe(1_000 + 150 + 0 + 200);
    // the shares need not add up to the payout (less was picked, the arbiter ruled): the parts together are exactly the payout
    const odd = claim({ terms: taxTerms([{ kind: 'standard', share: 1 }, { kind: 'zero', share: 1 }, { kind: 'reduced', share: 1 }]) });
    expect(taxOf(10_000, rows[1]!.rates, odd.terms.parts).map(p => p.amount)).toEqual([3_333, 3_333, 3_334]);
    for (const c of [basket, odd, claim({ mode: 1, terms: taxTerms('zero') })]) expect(await passes(c.w)).toBe(true);
    // a cheaper kind than the one in the plan
    const c = claim(), cheap = claim({ terms: taxTerms('zero', c.terms.salt) });
    expect(await passes({ ...cheap.w, tax_terms: c.pub.tax_terms })).toBe(false);
    expect(await passes({ ...cheap.w, tax_kinds: c.w.tax_kinds.map((k: string[]) => k.map((x, i) => i === 0 ? hex(kindField('zero')) : x)) })).toBe(false);
    expect(await passes({ ...c.w, part_shares: ['0', '0', '0', '0'] })).toBe(false);
    for (const bad of [[], [{ kind: 'A b', share: 1 }], [{ kind: 'zero', share: 0 }], [{ kind: 'zero', share: 1.5 }], Array(5).fill({ kind: 'zero', share: 1 })]) expect(() => taxTermsCm(taxTerms(bad))).toThrow();
  });

  test('a real proof is built and its public values are what the network computes', async () => {
    const c = claim(), t = performance.now();
    const proof = await proveWith('claimtax', c.w, claimTaxPublic(c.pub, hex(1n)));
    console.log('claimtax proof, ms:', Math.round(performance.now() - t));
    expect(proof.length).toBeGreaterThan(1000);
  });
});
