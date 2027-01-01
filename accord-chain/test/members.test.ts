// The tree of the anonymous limit list with stored nodes: the same root and paths as over all the leaves; one branch is recomputed.
import { describe, expect, test } from 'bun:test';
import { MemberTree } from '../src/members.ts';
import { appendLeaf, merklePath, hash, hex, TAG, EPOCH_MS, ZEROS, DEPTH } from '../src/zk.ts';
import { generateKeyPair, type Json } from 'accord-core';
import { genesisState, Machine, signTx } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const leaf = (i: number) => hash([BigInt(i + 1), 7n], TAG.MEMBER);

describe('anonymous limit tree', () => {
  test('the root and paths match the computation over all the leaves: appending, zeroing, rebuilding', () => {
    const leaves: bigint[] = [];
    let t = MemberTree.empty();
    expect(t.root).toBe(merklePath([], 0).root);
    for (let i = 0; i < 37; i++) { leaves.push(leaf(i)); t = t.set(i, leaves[i]!); }
    for (const i of [5, 0, 36]) { leaves[i] = 0n; t = t.set(i, 0n); }
    for (const i of [0, 1, 5, 17, 36]) expect(t.path(i)).toEqual(merklePath(leaves, i));
    expect(MemberTree.of(leaves).root).toBe(t.root);
    expect(t.size).toBe(37);
  });

  test('leaf numbers above 2^32: appending by the frontier and the stored tree give the same root and path', () => {
    for (const at of [2 ** 32 + 5, 2 ** 47 + 2 ** 31 + 1]) {
      const t = MemberTree.empty().set(at, leaf(1)), { path, root } = t.path(at);
      // the siblings are all empty, so the frontier before the leaf is the empty subtrees
      expect(appendLeaf(ZEROS.slice(0, DEPTH), at, leaf(1))).toBe(root);
      let cur = leaf(1), idx = BigInt(at);
      for (const s of path) { cur = idx & 1n ? hash([s, cur], TAG.NODE) : hash([cur, s], TAG.NODE); idx >>= 1n; }
      expect(cur).toBe(root);
    }
  });

  test('nodes are immutable: a change does not touch the former tree (a draft block does not harm the parent)', () => {
    const a = MemberTree.of([leaf(0), leaf(1), leaf(2)]);
    const r = a.root;
    const b = a.set(1, 0n);
    expect(a.root).toBe(r);
    expect(b.root).not.toBe(r);
    expect(b.root).toBe(merklePath([leaf(0), 0n, leaf(2)], 0).root);
  });

  test('changing a leaf in a large list is one branch, not all the leaves', () => {
    const n = 4000;
    const leaves = Array.from({ length: n }, (_, i) => leaf(i));
    const t0 = performance.now();
    let t = MemberTree.of(leaves);
    const buildMs = performance.now() - t0;
    const t1 = performance.now();
    for (let i = 0; i < 100; i++) t = t.set(n + i, leaf(n + i));
    const perSet = (performance.now() - t1) / 100;
    expect(perSet * 50).toBeLessThan(buildMs);                       // a branch is tens of times cheaper than recomputing everything
    expect(t.path(n + 50).root).toBe(t.root);
  });
});

describe('list roots in the network state', () => {
  test('enrolling passports: the root comes from the stored tree; former roots are valid until the end of the next minute, then forgotten', () => {
    const T0 = Date.parse('2026-11-24T10:00:00Z'), W = world(4, T0);
    const s = genesisState(W.g);
    let now = T0;
    const enroll = (k: ReturnType<typeof generateKeyPair>, i: number) => {
      now += 1000;
      const m = new Machine(s, now); m.begin();
      const r = m.apply(signTx(k, { chain: W.g.chain, type: 'passport.enroll', body: { ...passport(W.verifier, k.did, 'person', {}, new Date(now)), secret_hash: hex(BigInt(i + 1)) } as unknown as Json, at: now }));
      s.time = now;
      return r;
    };
    const ks = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    ks.forEach((k, i) => expect(enroll(k, i).ok).toBe(true));
    expect(s.members.root).toBe(hex(merklePath(s.members.leaves.map(BigInt), 0).root));
    expect(Object.keys(s.members.roots).length).toBe(4);                  // the empty one and three after the enrollments
    now += 2 * EPOCH_MS;
    new Machine(s, now).begin();
    expect(Object.keys(s.members.roots)).toEqual([s.members.root]);       // the old roots are forgotten, the current one is not
  });
});
