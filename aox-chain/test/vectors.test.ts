// Проверка по эталонным примерам сети Accord (spec 12): исполнение блоков от генезиса и производные хеши.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keyPairFromSeed, fromHex, utf8, toHex as toHexU } from 'aox-core';
import { verifyStateProof, stateLeaves, leafHash, keyPath, genesisState, verifyBlock, stateHash, blockId, txErrors, txId, hash, hex, unhex, noteCommitment, nullifierOf, ownerOf, ZEROS, DEPTH, appendLeaf,
  fieldOf, assetField, escrowField, bindField, lineCommitment, amountCommitment, memberLeaf, secretHashOf, rateNullifier } from '../src/index.ts';

const path = process.env.AOX_CHAIN_VECTORS ?? fileURLToPath(new URL('../../aox-protocol/test-vectors/v0/chain.json', import.meta.url));
const v = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;

describe.skipIf(!v)('эталонные примеры сети Accord', () => {
  test('ключи и генезис', () => {
    for (const k of v.keys) expect(keyPairFromSeed(fromHex(k.seed_hex)).did).toBe(k.did);
    expect(stateHash(genesisState(v.genesis))).toBe(v.genesis_state_hash);
  });
  test('блоки исполняются от генезиса: итоги и хеши состояний совпадают', () => {
    let s = genesisState(v.genesis);
    for (const b of v.blocks) {
      expect(blockId(b.block)).toBe(b.block_id);
      for (const t of b.block.txs) expect(txErrors(t, v.genesis.chain)).toEqual([]);
      const r = verifyBlock(s, b.block, b.block.time);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect([b.name, r.exec.results.map(x => ({ id: x.id, ok: x.ok, code: x.code }))]).toEqual([b.name, b.results]);
      expect(r.exec.results.map(x => x.id)).toEqual(b.block.txs.map(txId));
      expect(r.exec.state.balances).toEqual(b.balances);
      s = r.exec.state;
    }
    // подменённый блок не проходит: другое состояние
    const last = v.blocks.at(-1).block;
    let s2 = genesisState(v.genesis);
    for (const b of v.blocks.slice(0, -1)) { const r = verifyBlock(s2, b.block, b.block.time); if (r.ok) s2 = r.exec.state; }
    expect(verifyBlock(s2, { ...last, txs: last.txs.slice(0, 1) }, last.time).ok).toBe(false);
  });
  test('корень состояния: листья, доказательства присутствия и отсутствия', () => {
    const r = v.state_root;
    expect(r.root).toBe(v.blocks.at(-1).state_hash);
    for (const l of r.leaves) { expect(toHexU(keyPath(l.k))).toBe(l.path_hex); expect(toHexU(leafHash({ k: l.k, v: l.v }))).toBe(l.hash_hex); }
    for (const p of r.proofs) expect([p.name, verifyStateProof(r.root, p.proof)]).toEqual([p.name, true]);
    expect(r.proofs[0].proof.value).toBeGreaterThan(0);
    expect(r.proofs[2].proof.value).toBeNull();
    expect(verifyStateProof(r.root, { ...r.proofs[0].proof, value: r.proofs[0].proof.value + 1 })).toBe(false);
  });

  test('хеш Poseidon2 и производные', () => {
    const h = v.hash;
    for (const c of h.poseidon2_sponge) expect(hex(hash(c.xs.map(unhex), BigInt(c.tag)))).toBe(c.out);
    expect(hex(fieldOf(utf8(h.field_of.utf8)))).toBe(h.field_of.out);
    expect(hex(assetField(h.asset.code))).toBe(h.asset.out);
    expect(hex(escrowField(h.escrow.id))).toBe(h.escrow.out);
    expect(hex(bindField(h.binding.s))).toBe(h.binding.out);
    expect(hex(ZEROS[DEPTH]!)).toBe(h.tree.empty_root);
    const fr = ZEROS.slice(0, DEPTH);
    expect(h.tree.leaves.map((l: string, i: number) => hex(appendLeaf(fr, i, unhex(l))))).toEqual(h.tree.roots_after_append);
    const n = h.note, sk = unhex(n.sk);
    expect(hex(ownerOf(sk))).toBe(n.owner);
    expect(hex(noteCommitment(BigInt(n.value), assetField(n.asset), ownerOf(sk), unhex(n.rho)))).toBe(n.cm);
    expect(hex(nullifierOf(sk, unhex(n.cm)))).toBe(n.nullifier);
    const l = h.line;
    expect(hex(lineCommitment(BigInt(l.cap), assetField(l.asset), escrowField(l.escrow), l.index, unhex(l.recipient), unhex(l.payer), unhex(l.blind)))).toBe(l.cm);
    expect(hex(amountCommitment(BigInt(h.amount.value), unhex(h.amount.blind)))).toBe(h.amount.cm);
    const m = h.member;
    expect(hex(secretHashOf(unhex(m.secret)))).toBe(m.secret_hash);
    expect(hex(memberLeaf(unhex(m.secret_hash), m.quota))).toBe(m.leaf);
    expect(hex(rateNullifier(unhex(m.secret), 29, 3))).toBe(m.rate_nf_epoch_29_k_3);
  });
});
