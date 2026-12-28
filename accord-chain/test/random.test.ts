// The network's random number (spec 12 §Random number, ADR 0121): the proposer cannot choose it by the contents of its block.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, keyPairFromSeed, rotateKeys, type KeyPair } from 'accord-core';
import { buildBlock, verifyBlock, genesisState, signTx, turnOf, turnCommit, type Block, type State } from '../src/index.ts';
import { world } from './helpers.ts';

const T0 = Date.parse('2026-12-28T10:00:00Z');
const W = world(4, T0);
const step = (s: State, k: KeyPair, i = 0) => {
  const at = s.time + 1000;
  const tx = signTx(generateKeyPair(), { chain: W.g.chain, type: 'transfer', body: { currency: 'THB', amount: 1 + i, to: W.verifier.did }, at });
  return { at, ...buildBlock(s, [tx], at, k) };
};

describe('the random number', () => {
  test('is the same whatever the block holds, and different after every block; only the proposer\'s own secret opens the commitment', () => {
    let s = genesisState(W.g);
    const seen = new Set<string>([s.random]);
    for (const k of W.nodes) { const b = step(s, k); expect(b.block.reveal).toBeNull(); expect(verifyBlock(s, b.block, b.at).ok).toBe(true); s = b.exec.state; seen.add(s.random); }
    const a = W.nodes[0]!, one = step(s, a, 1), two = step(s, a, 2);
    expect(one.block.txs).not.toEqual(two.block.txs);
    expect(one.block.random).toBe(two.block.random);
    expect(one.block.random).not.toBe(step(s, W.nodes[1]!).block.random);
    const r = verifyBlock(s, one.block, one.at);
    expect(r.ok).toBe(true);
    const bad = (x: Partial<Block>) => { const v = verifyBlock(s, { ...one.block, ...x }, one.at); return v.ok ? null : v.error; };
    expect(bad({ reveal: null })).toMatch(/reveal/);                                 // it may not keep silent about its secret
    expect(bad({ reveal: turnOf(s, W.nodes[1]!).reveal })).toMatch(/reveal/);
    expect(bad({ random: s.random })).toMatch(/random number/);
    expect(bad({ proposer: W.verifier.did, reveal: null })).toMatch(/not a validator/);
    expect(bad({ next: 'x' as never })).toMatch(/next/);
    for (const k of W.nodes) { const b = step(s, k); expect(turnCommit(b.block.reveal!)).toBe(s.turns![k.did]!.commit); s = b.exec.state; seen.add(s.random); }
    expect(seen.size).toBe(9);
  });

  test('a validator that has changed its keys still opens what it committed to before', () => {
    const next = crypto.getRandomValues(new Uint8Array(32)), k = keyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)), { next });
    const g = genesisState({ ...W.g, accreditations: [...W.g.accreditations, { subject: k.did, roles: ['validator'], until: T0 + 1e9 }] });
    const s = step(g, k).exec.state;
    rotateKeys(k, next, { now: new Date(T0) });
    const b = step(s, k);
    expect(verifyBlock(s, b.block, b.at).ok).toBe(true);
    const after = step(b.exec.state, k);
    expect(verifyBlock(b.exec.state, after.block, after.at).ok).toBe(true);
  });
});
