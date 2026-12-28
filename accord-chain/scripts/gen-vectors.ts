// Accord network reference examples (spec 12): operations, blocks, results, state hashes; the Poseidon2 hash, notes, the tree.
// Writes accord-protocol/test-vectors/v0/chain.json. Run: bun run gen-vectors
import { keyPairFromSeed, fromHex, toHex, createOffer, acceptOffer, signFact, utf8, type KeyPair, type Json, type HashId } from 'accord-core';
import { stateProof, stateLeaves, leafHash, keyPath, bindGenesis, DEFAULT_PARAMS, genesisState, buildBlock, stateHash, blockId, signTx, txId, hash, hex, noteCommitment, nullifierOf, viewKeyOf, ownerOf, ZEROS, DEPTH, appendLeaf,
  drawKey, fieldOf, assetField, escrowField, bindField, lineCommitment, amountCommitment, memberLeaf, secretHashOf, rateNullifier, type Genesis, type Tx, type Block } from '../src/index.ts';

const out = new URL('../../accord-protocol/test-vectors/v0/chain.json', import.meta.url);
const seed = (n: number) => fromHex(n.toString(16).padStart(2, '0').repeat(32));
const K = (n: number) => keyPairFromSeed(seed(n));
const row = (name: string, n: number, k: KeyPair) => ({ name, seed_hex: toHex(seed(n)), did: k.did });
const T0 = Date.parse('2026-11-28T09:00:00Z'), YEAR = 365 * 86_400_000;

const [accreditor, ledger, v1, v2, v3, v4, issuer, verifier, alice, bob, stranger] = [0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda].map(K) as KeyPair[];
const g = bindGenesis({ v: 0, chain: 'accord-vectors', ledger: ledger!.did, time: T0, accreditors: [accreditor!.did],
  accreditations: [...[v1, v2, v3, v4].map(k => ({ subject: k!.did, roles: ['validator'], until: T0 + YEAR })),
    { subject: issuer!.did, roles: ['issuer'], until: T0 + YEAR }, { subject: verifier!.did, roles: ['verifier', 'reserve'], until: T0 + YEAR }],
  params: DEFAULT_PARAMS });
const tx = (k: KeyPair, type: Tx['type'], body: Json, at: number) => signTx(k, { chain: g.chain, type, body, at });

// an agreement with a plan for open escrow
const plan = { mode: 'escrow', ledger: ledger!.did, payer: 'buyer', currency: 'RUB',
  payouts: [{ to: 'seller', cap: 30_000, release: { fact: 'got', by: 'buyer' } }], refund_all: { deadline: { ms: 3_600_000 } } };
const offer = createOffer(alice!, { profile: 'demo/v0', roles: { buyer: alice!.did, seller: bob!.did }, terms: { payment: plan } as unknown as Json, ttlMs: 3_600_000, now: new Date(T0 + 1000) });
const agreement = { offer, acceptances: [acceptOffer(bob!, offer, new Date(T0 + 2000))] };
const { offerId } = await import('accord-core');
const id = offerId(offer);
const got = signFact(alice!, { agreement: id, role: 'buyer', event: 'got', data: null, now: new Date(T0 + 40_000) });

const t1 = tx(verifier!, 'reserve.attest', { issuer: issuer!.did, currency: 'RUB', amount: 1_000_000, until: T0 + YEAR }, T0 + 5_000);
const t2 = tx(issuer!, 'issue', { currency: 'RUB', amount: 100_000, to: alice!.did }, T0 + 6_000);
const t3 = tx(alice!, 'transfer', { currency: 'RUB', amount: 20_000, to: bob!.did }, T0 + 7_000);
const t4 = tx(issuer!, 'issue', { currency: 'RUB', amount: 2_000_000, to: alice!.did }, T0 + 8_000);              // beyond the reserve
const plan_blocks: { name: string; time: number; txs: Tx[]; expect_codes: (string | null)[] }[] = [
  { name: 'reserve, issuance, transfer, issuance beyond the reserve', time: T0 + 10_000, txs: [t1, t2, t3, t4], expect_codes: [] },
  { name: 'transfer without money, repeat, limit without a passport (2 in a row), stake', time: T0 + 20_000, txs: [
    tx(bob!, 'transfer', { currency: 'RUB', amount: 999_999, to: alice!.did }, T0 + 15_000),
    t3,
    tx(stranger!, 'transfer', { currency: 'RUB', amount: 1, to: alice!.did }, T0 + 15_001),
    tx(stranger!, 'transfer', { currency: 'RUB', amount: 1, to: alice!.did }, T0 + 15_002),
    tx(stranger!, 'transfer', { currency: 'RUB', amount: 1, to: alice!.did }, T0 + 15_003),
    tx(bob!, 'stake.lock', { currency: 'RUB', amount: 5_000, beneficiary: accreditor!.did, purpose: 'arbiter' }, T0 + 16_000),
  ], expect_codes: [] },
  { name: 'open escrow: lock, the fact "received" — payout to the seller', time: T0 + 50_000, txs: [
    tx(alice!, 'escrow.open', { agreement } as unknown as Json, T0 + 30_000),
    tx(alice!, 'escrow.fact', { fact: got } as unknown as Json, T0 + 41_000),
  ], expect_codes: [] },
];

let s = genesisState(g);
const blocks: { name: string; block: Block; results: { id: HashId; ok: boolean; code: string | null }[]; state_hash: HashId; balances: unknown; refused: { tx: Tx; code: string | null }[] }[] = [];
for (const b of plan_blocks) {
  const { block, exec } = buildBlock(s, b.txs, b.time, v1!);
  blocks.push({ name: b.name, block, results: exec.results.filter(r => !r.refused).map(r => ({ id: r.id, ok: r.ok, code: r.code })), state_hash: block.state, balances: exec.state.balances,
    // never in a block: an operation that is not admitted leaves no trace
    refused: exec.results.filter(r => r.refused).map(r => ({ tx: b.txs.find(t => txId(t) === r.id)!, code: r.code })) });
  s = exec.state;
}
const f = (x: bigint) => hex(x);
const frontier = ZEROS.slice(0, DEPTH);
const roots = [1n, 2n, 3n].map((leaf, i) => f(appendLeaf(frontier, i, leaf)));
const sk = fieldOf(utf8('example wallet key'));
const cm = noteCommitment(150_000n, assetField('RUB'), ownerOf(sk), 777n);
await Bun.write(out, JSON.stringify({
  description: 'Accord: the Accord network — operations, blocks, results, state hashes; the Poseidon2 hash and derivatives. See spec/12-network.md',
  keys: [row('accreditor', 0xd0, accreditor!), row('ledger', 0xd1, ledger!), row('validator_1', 0xd2, v1!), row('validator_2', 0xd3, v2!), row('validator_3', 0xd4, v3!), row('validator_4', 0xd5, v4!),
    row('issuer', 0xd6, issuer!), row('verifier', 0xd7, verifier!), row('alice', 0xd8, alice!), row('bob', 0xd9, bob!), row('stranger', 0xda, stranger!)],
  genesis: g,
  genesis_state_hash: stateHash(genesisState(g)),
  blocks: blocks.map(b => ({ ...b, block_id: blockId(b.block) })),
  checks: ['each operation: id = JCS hash of the operation; signature over "accord/tx/v0\\n" ‖ JCS(without sig)',
    'execute the blocks in order from genesis: the results (ok, code) and state_hash of each block match',
    'a block with an operation from refused added to it is not valid: such an operation is not admitted (expired, repeated, over the limit)',
    'invariant: the issuer\'s position = the money in circulation (open accounts + escrow + stakes)'],
  state_root: {
    rule: 'spec 12 §State root: leaves { k, v }, path — SHA-256(JCS(k)), leaf — SHA-256("accord/state-leaf/v1\\n" ‖ JCS({k, v})), node — SHA-256("accord/state-node/v1\\n" ‖ left ‖ right), empty — 32 zero bytes; a subtree with one leaf is the leaf itself',
    after_block: blocks.length,
    root: blocks.at(-1)!.state_hash,
    leaves: stateLeaves(s).slice(0, 6).map(l => ({ ...l, path_hex: toHex(keyPath(l.k)), hash_hex: toHex(leafHash(l)) })),
    leaf_count: stateLeaves(s).length,
    proofs: [
      { name: 'Alice\'s balance', proof: stateProof(s, ['balance', alice!.did, 'RUB']) },
      { name: 'Bob\'s balance', proof: stateProof(s, ['balance', bob!.did, 'RUB']) },
      { name: 'no such account (absence)', proof: stateProof(s, ['balance', stranger!.did, 'RUB']) },
    ],
  },
  // the lot (§Drawing a role): keys, the block's random number, the deal → the drawn key
  draws: [blocks[0]!.block.random, blocks.at(-1)!.block.random].map(random => { const keys = [alice!.did, bob!.did, stranger!.did]; return { keys, random, escrow: id, drawn: drawKey(keys, random, id) }; }),
  hash: {
    poseidon2_sponge: [{ xs: ['0x01', '0x02', '0x03'].map(x => f(BigInt(x))), tag: 1, out: f(hash([1n, 2n, 3n], 1n)) },
      { xs: [f(5n)], tag: 4, out: f(hash([5n], 4n)) }, { xs: [1n, 2n, 3n, 4n, 5n].map(f), tag: 5, out: f(hash([1n, 2n, 3n, 4n, 5n], 5n)) }],
    field_of: { utf8: 'abc', out: f(fieldOf(utf8('abc'))) },
    asset: { code: 'RUB', out: f(assetField('RUB')) },
    escrow: { id, out: f(escrowField(id)) },
    binding: { s: 'withdraw:' + bob!.did, out: f(bindField('withdraw:' + bob!.did)) },
    tree: { depth: DEPTH, empty_root: f(ZEROS[DEPTH]!), leaves: [1n, 2n, 3n].map(f), roots_after_append: roots },
    note: { sk: f(sk), owner: f(ownerOf(sk)), value: 150_000, asset: 'RUB', rho: f(777n), cm: f(cm), nullifier: f(nullifierOf(viewKeyOf(sk), cm)) },
    line: { cap: 5000, asset: 'RUB', escrow: id, index: 0, recipient: f(11n), payer: f(22n), blind: f(33n), cm: f(lineCommitment(5000n, assetField('RUB'), escrowField(id), 0, 11n, 22n, 33n)) },
    amount: { value: 1200, blind: f(44n), cm: f(amountCommitment(1200n, 44n)) },
    member: { secret: f(55n), secret_hash: f(secretHashOf(55n)), quota: 10, leaf: f(memberLeaf(secretHashOf(55n), 10)), rate_nf_epoch_29_k_3: f(rateNullifier(55n, 29, 3)) },
  },
}, null, 2) + '\n');
console.log('written:', out.pathname);
for (const b of blocks) console.log(b.name, b.results.map(r => r.code ?? 'ok').join(', '));
process.exit(0);
