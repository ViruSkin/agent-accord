// Check against the Accord network's reference examples (spec 12): executing blocks from genesis and derived hashes.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keyPairFromSeed, fromHex, utf8, toHex as toHexU } from 'accord-core';
import { verifyStateProof, stateLeaves, leafHash, keyPath, genesisState, verifyBlock, stateHash, blockId, txErrors, txId, hash, hex, unhex, noteCommitment, nullifierOf, viewKeyOf, ownerOf, ZEROS, DEPTH, appendLeaf,
  drawKey, fieldOf, assetField, escrowField, bindField, lineCommitment, amountCommitment, memberLeaf, secretHashOf, rateNullifier, txProofOk, needsProof, shutdownZk } from '../src/index.ts';

const path = process.env.ACCORD_CHAIN_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/chain.json', import.meta.url));
const v = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;

describe.skipIf(!v)('Accord network reference examples', () => {
  test('keys and genesis', () => {
    for (const k of v.keys) expect(keyPairFromSeed(fromHex(k.seed_hex)).did).toBe(k.did);
    expect(stateHash(genesisState(v.genesis))).toBe(v.genesis_state_hash);
  });
  test('blocks are executed from genesis: the results and state hashes match', () => {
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
      for (const x of b.refused) expect([x.code, verifyBlock(s, { ...b.block, txs: [...b.block.txs, x.tx] }, b.block.time).ok]).toEqual([x.code, false]);
      s = r.exec.state;
    }
    // a substituted block does not pass: a different state
    const last = v.blocks.at(-1).block;
    let s2 = genesisState(v.genesis);
    for (const b of v.blocks.slice(0, -1)) { const r = verifyBlock(s2, b.block, b.block.time); if (r.ok) s2 = r.exec.state; }
    expect(verifyBlock(s2, { ...last, txs: last.txs.slice(0, 1) }, last.time).ok).toBe(false);
  });
  test('state root: leaves, proofs of presence and absence', () => {
    const r = v.state_root;
    expect(r.root).toBe(v.blocks.at(-1).state_hash);
    for (const l of r.leaves) { expect(toHexU(keyPath(l.k))).toBe(l.path_hex); expect(toHexU(leafHash({ k: l.k, v: l.v }))).toBe(l.hash_hex); }
    for (const p of r.proofs) expect([p.name, verifyStateProof(r.root, p.proof)]).toEqual([p.name, true]);
    expect(r.proofs[0].proof.value).toBeGreaterThan(0);
    expect(r.proofs[2].proof.value).toBeNull();
    expect(verifyStateProof(r.root, { ...r.proofs[0].proof, value: r.proofs[0].proof.value + 1 })).toBe(false);
  });

  test('the Poseidon2 hash and derivatives', () => {
    for (const d of v.draws) expect(drawKey([...d.keys].reverse(), d.random, d.escrow)).toBe(d.drawn);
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
    expect(hex(nullifierOf(viewKeyOf(sk), unhex(n.cm)))).toBe(n.nullifier);
    const l = h.line;
    expect(hex(lineCommitment(BigInt(l.cap), assetField(l.asset), escrowField(l.escrow), l.index, unhex(l.recipient), unhex(l.payer), unhex(l.blind)))).toBe(l.cm);
    expect(hex(amountCommitment(BigInt(h.amount.value), unhex(h.amount.blind)))).toBe(h.amount.cm);
    const m = h.member;
    expect(hex(secretHashOf(unhex(m.secret)))).toBe(m.secret_hash);
    expect(hex(memberLeaf(unhex(m.secret_hash), m.quota))).toBe(m.leaf);
    expect(hex(rateNullifier(unhex(m.secret), 29, 3))).toBe(m.rate_nf_epoch_29_k_3);
  });
});

const runPath = process.env.ACCORD_CHAIN_RUN_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/chain-run.json', import.meta.url));
const run = existsSync(runPath) ? JSON.parse(readFileSync(runPath, 'utf8')) : null;

describe.skipIf(!run)('Accord network reference examples: a live network (shielded wallets, escrow, equivocation)', () => {
  test('blocks are executed from genesis with the proofs checked: the results and roots match', async () => {
    for (const k of run.keys) expect(keyPairFromSeed(fromHex(k.seed_hex), k.next_seed_hex ? { next: fromHex(k.next_seed_hex) } : {}).did).toBe(k.did);
    let s = genesisState(run.genesis);
    for (const b of run.blocks) {
      expect(blockId(b.block)).toBe(b.block_id);
      const proven = new Set<string>();
      for (const t of b.block.txs) if (needsProof(t)) { if (await txProofOk(t)) proven.add(txId(t)); }
      const r = verifyBlock(s, b.block, b.block.time, id => proven.has(id));
      expect([b.height, r.ok]).toEqual([b.height, true]);
      if (!r.ok) return;
      expect(r.exec.results.map(x => ({ id: x.id, ok: x.ok, code: x.code }))).toEqual(b.results.map((x: { id: string; ok: boolean; code: string | null }) => ({ id: x.id, ok: x.ok, code: x.code })));
      expect(b.block.state).toBe(b.state_root);
      s = r.exec.state;
    }
    // a corrupted proof: a block with the same operation does not match by the root
    const sh = run.blocks.find((b: { results: { type: string }[] }) => b.results.some(x => x.type === 'shield.transfer'));
    const t = sh.block.txs.find((x: { type: string }) => x.type === 'shield.transfer');
    expect(await txProofOk({ ...t, body: { ...t.body, proof: t.body.proof.slice(0, -4) + (t.body.proof.endsWith('AAAA') ? 'BBBB' : 'AAAA') } })).toBe(false);
    await shutdownZk();
  }, 600_000);

  test('shielded and anonymous operations contain no people\'s dids', () => {
    const who = run.keys.filter((k: { name: string }) => ['alice', 'bob'].includes(k.name)).map((k: { did: string }) => k.did);
    const txs = run.blocks.flatMap((b: { block: { txs: { type: string; body: { rl?: unknown } }[] } }) => b.block.txs).filter((t: { type: string; body: { rl?: unknown } }) => t.type.startsWith('shield.') || t.body?.rl);
    expect(txs.length).toBeGreaterThan(5);
    // Alice is in the anonymous limit list — her shielded operations go without her did; transfers and shielded escrow contain no person's did
    // (Bob is not in the list: his withdrawal, deposit and redemption are signed with his did, this is the open side of the operation)
    for (const t of txs) { const text = JSON.stringify(t); for (const d of who) if (d === who[0] || t.type === 'shield.transfer' || t.type.startsWith('shield.escrow.')) expect([t.type, text.includes(d)]).toEqual([t.type, false]); }
  });

  test('state root: leaves of all kinds, proofs of presence and absence', () => {
    const r = run.state_root;
    expect(r.root).toBe(run.blocks.at(-1).state_root);
    for (const l of r.leaves) { expect(toHexU(keyPath(l.k))).toBe(l.path_hex); expect(toHexU(leafHash({ k: l.k, v: l.v }))).toBe(l.hash_hex); }
    for (const p of r.proofs) expect([p.name, verifyStateProof(r.root, p.proof)]).toEqual([p.name, true]);
    expect(r.proofs.at(-1).proof.value).toBeNull();
    // together with chain.json the examples cover all kinds of leaves in the table of spec 12 §State root
    const all = new Set([...r.kinds, ...v.state_root.leaves.map((l: { k: unknown[] }) => String(l.k[0])), 'escrow']);
    for (const k of ['config', 'head', 'accreditation', 'passport', 'revoked', 'bucket', 'seen', 'balance', 'issuer', 'reserve', 'redemption', 'stake',
      'equivocation', 'pescrow', 'audit_copy', 'member', 'members', 'enrolled', 'rate', 'use', 'holding', 'pool', 'pool_root', 'nullifier']) expect([k, all.has(k)]).toEqual([k, true]);
  });
});
