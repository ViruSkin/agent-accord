// Accord network reference examples (spec 12), part 2: a live network of four nodes in one process.
// Shielded wallets and proofs, an anonymous sender, shielded escrow with a dispute, a hidden review ticket, audit
// copies, documents, an issuer's successor, key rotation, a validator's equivocation. Writes accord-protocol/test-vectors/v0/chain-run.json. Run: bun run gen-vectors:run
// The proofs are random: a rerun gives a different file with the same checks. A released file is not regenerated.
import { rmSync, readFileSync } from 'node:fs';
import { keyPairFromSeed, fromHex, toHex, hashId, signFact, rotateKeys, signQuote, dealKeyBinding, type KeyPair, type Json, type HashId } from 'accord-core';
import { newTicketSecret } from '../src/review-hidden.ts';
import { ChainNode, ChainClient, Wallet, bindGenesis, DEFAULT_PARAMS, genesisState, verifyBlock, blockId, txId, stateLeaves, leafHash, keyPath, stateProof, signVote,
  commitAmount, shutdownZk, txProofOk, needsProof, type Genesis, type Peer, type PlanPublic, type LineOpening, type Block, type State } from '../src/index.ts';
import { issueCredential, auditTagKey } from 'accord-core';

const out = new URL('../../accord-protocol/test-vectors/v0/chain-run.json', import.meta.url);
const dir = new URL('../.test-data/vectors-run/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const seed = (n: number) => fromHex(n.toString(16).padStart(2, '0').repeat(32));
// the stranger rotates its keys during the run: the next secret is committed to in advance
const NEXT = fromHex('5a'.repeat(32));
const K = (n: number) => keyPairFromSeed(seed(n), n === 0xea ? { next: NEXT } : {});
const row = (name: string, n: number, k: KeyPair) => ({ name, seed_hex: toHex(seed(n)), did: k.did });
const YEAR = 365 * 86_400_000, T0 = Date.now();
const names = ['accreditor', 'ledger', 'validator_1', 'validator_2', 'validator_3', 'validator_4', 'issuer', 'verifier', 'alice', 'bob', 'stranger',
  'auditor_1', 'auditor_2', 'auditor_3', 'buyer_key', 'seller_key', 'arbiter_key', 'issuer_2', 'seller'];
const ks = names.map((_, i) => K(0xe0 + i));
const [accreditor, ledger, v1, v2, v3, v4, issuer, verifier, alice, bob, stranger, au1, au2, au3, kb, kSel, ka, issuer2, seller] = ks as KeyPair[];
const g = bindGenesis({ v: 0, chain: 'accord-vectors-run', ledger: ledger!.did, time: T0, accreditors: [accreditor!.did],
  accreditations: [...[v1, v2, v3, v4].map(k => ({ subject: k!.did, roles: ['validator'], until: T0 + YEAR })),
    { subject: issuer!.did, roles: ['issuer'], until: T0 + YEAR }, { subject: verifier!.did, roles: ['verifier', 'reserve'], until: T0 + YEAR }],
  audit: { jurisdictions: [{ code: 'XX', members: [au1, au2, au3].map((k, i) => ({ did: k!.did, name: 'auditor ' + (i + 1), keyset: k!.keyset })), k: 2, currencies: ['THB'] }] },
  params: DEFAULT_PARAMS });

const nodes: ChainNode[] = [], peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: g, keys: [v1, v2, v3, v4][i]!, port: 0, peers: [...peers], timeouts: { propose: 1500, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i % 4]!.url, k, g.chain); clients.push(c); return c; };
// the operation tag keys (spec 11 §Search by person) come straight from the example's auditors, without their servers
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); w.tagKeySource = async () => [au1, au2, au3].map(a => ({ key: auditTagKey(a!, k.did), set: a!.gen })); await w.attach(c); return { c, w }; };
const ok = <T extends { ok: boolean; error?: string | null }>(what: string, r: T): T => { if (!r.ok) throw new Error(what + ': ' + r.error); console.log('✓', what); return r; };
const passport = (subject: string, kind: 'person' | 'organization', claims: Record<string, unknown> = {}) =>
  issueCredential(verifier!, { subject: subject as never, kind, claims: { human: true, ...claims } as never, ttlMs: YEAR });

const story: string[] = [];
const step = async <T extends { ok: boolean; error?: string | null }>(what: string, p: Promise<T>) => { const r = ok(what, await p); story.push(what); return r; };

const V = await connect(verifier!, 1), Acc = await connect(accreditor!, 2), St = await connect(stranger!, 3);
await step('issuer reserve', V.send('reserve.attest', { issuer: issuer!.did, currency: 'THB', amount: 10_000_000, until: T0 + YEAR }));
await step('accreditation of the second issuer', Acc.send('accredit', { subject: issuer2!.did, roles: ['issuer'], until: T0 + YEAR }));
const I = await wallet(issuer!, 0), A = await wallet(alice!, 1), B = await wallet(bob!, 2), S = await wallet(kSel, 3), R = await wallet(ka!, 0);
await step('Bob\'s passport is bound', B.c.send('passport.bind', passport(bob!.did, 'person') as never));
await step('Alice\'s passport is bound', A.c.send('passport.bind', passport(alice!.did, 'person') as never));
await step('Alice\'s passport is in the anonymous limit list', A.w.enroll(passport(alice!.did, 'person', { ops: { burst: 5, per_min: 5 } })));
await step('issuance to Alice\'s shielded wallet', I.w.mintTo(A.w.address, 2_000_00, 'THB'));
await A.w.waitBalance('THB', 2_000_00);
await step('shielded transfer to Bob without the sender\'s name', A.w.send(B.w.address, 300_00, 'THB'));
await B.w.waitBalance('THB', 300_00);
await step('Bob withdraws to an open account', B.w.withdraw(bob!.did, 100_00, 'THB'));
await step('Bob deposits back into the shielded wallet', B.w.deposit(40_00, 'THB'));
const red = await step('Bob makes a shielded redemption at the issuer', B.w.redeem(issuer!.did, 20_00, 'THB', bob!.did));
await step('the issuer confirmed the payment for the redemption', I.c.send('redeem.paid', { id: (red as unknown as { id: string }).id }));

// shielded escrow with a dispute: amounts and people are hidden, the arbiter's ruling has hidden amounts
const keys = { buyer: kb!.did, seller: kSel!.did, arbiter: ka!.did };
const [cb, cs, ca] = await Promise.all([connect(kb!, 1), connect(kSel!, 2), connect(ka!, 3)]);
const id = hashId({ deal: 'vectors-run' });
const ruling = { fact: 'ruling', by: 'arbiter' };
const plan: PlanPublic = { payer: 'buyer',
  payouts: [
    { to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'seller' }, release: { any: [{ fact: 'received', by: 'buyer' }, ruling] } },
    { to: 'arbiter', from_deposits: true, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
  ],
  refund_all: { all: [{ deadline: { ms: 3_600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] },
  forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' }, dispute_event: 'dispute' };
await step('issuance to the seller for the deposit', I.w.mintTo(S.w.address, 100_00, 'THB'));
await S.w.waitBalance('THB', 100_00);
const lk = await step('the buyer locks the payment in shielded escrow', A.w.lockEscrow(kb!, { escrow: id, plan, keys, currency: 'THB', lines: [{ cap: 500_00, to: S.w.address }] }));
const ds = await step('the seller makes a deposit — the arbiter\'s fee', S.w.depositEscrow(kSel!, { escrow: id, role: 'seller', currency: 'THB', lines: [{ payout: 1, cap: 50_00, to: R.w.address }] }));
await step('the seller\'s fact "handed over"', cs.send('shield.escrow.fact', { fact: signFact(kSel!, { agreement: id as never, role: 'seller', event: 'handed_over' }) as never }));
const db = await step('the buyer makes a deposit and opens a dispute', A.w.depositEscrow(kb!, { escrow: id, role: 'buyer', currency: 'THB', lines: [{ payout: 1, cap: 50_00, to: R.w.address }] }));
await step('the buyer\'s fact "dispute"', cb.send('shield.escrow.fact', { fact: signFact(kb!, { agreement: id as never, role: 'buyer', event: 'dispute' }) as never }));
const part = commitAmount(300_00);
await step('the arbiter\'s ruling: 300 to the seller, the losing seller pays', ca.send('shield.escrow.fact', { fact: signFact(ka!, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: part.cm, forfeit: ['seller'] } }) as never }));
const second = await ca.send('shield.escrow.fact', { fact: signFact(ka!, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: commitAmount(0).cm, forfeit: ['buyer'] } }) as never });
if (second.ok) throw new Error('the second ruling was accepted'); story.push('the arbiter\'s second ruling — refused (conflict)');
const [o0] = lk.openings as [LineOpening];
await step('the payout to the seller by the ruling, the remainder to the buyer', A.w.claimLine(kb!, { opening: o0, line: 0, mode: 0, src: part }));
await step('to the arbiter — from the seller\'s deposit', R.w.claimLine(ka!, { opening: (ds.openings as LineOpening[])[0]!, line: 1, mode: 0 }));
await step('the buyer\'s deposit is refunded', A.w.claimLine(kb!, { opening: (db.openings as LineOpening[])[0]!, line: 2, mode: 1 }));

// a hidden review ticket (ADR 0064): the deal is closed, the buyer adds a leaf to the seller's tree; the seller is linked to its
// deal key by the link from the quote (deal_key_proof) — the network does not know who the buyer is
const sq = signQuote(seller!, { to: alice!.did, profile: 'vectors/v0', request: {}, terms: { deal_key: kSel!.did }, ttlMs: 3_600_000 });
const ticket = newTicketSecret();
await step('a hidden review ticket about the seller', cb.send('review.ticket', { escrow: id, role: 'buyer', subject_role: 'seller', subject: seller!.did, link: dealKeyBinding(sq) as unknown as Json, secret_hash: ticket.secret_hash }));
const again = await cb.send('review.ticket', { escrow: id, role: 'buyer', subject_role: 'seller', subject: seller!.did, link: dealKeyBinding(sq) as unknown as Json, secret_hash: newTicketSecret().secret_hash });
if (again.ok) throw new Error('the second ticket was accepted'); story.push('a second ticket of the same role — refused (conflict)');

// documents: issue, transfer, use
const tag = hashId({ doc: 'vectors-run' }), use = hashId({ use: 'vectors-run' });
await step('the document is registered at issue', I.c.send('document.register', { tag, holder: alice!.did, transfers: 1 }));
await step('the document is transferred to Bob', A.c.send('document.transfer', { tag, issuer: issuer!.did, to: bob!.did }));
await step('the document is used', B.c.send('document.use', { tag: use }));
// issuer successor (ADR 0068): the accreditor hands over part of the obligations, the successor assumes them within its reserve
await step('reserve of the second issuer', V.send('reserve.attest', { issuer: issuer2!.did, currency: 'THB', amount: 1_000_000, until: T0 + YEAR }));
const succ = await step('the accreditor appointed an issuer\'s successor', Acc.send('issuer.succession', { issuer: issuer!.did, successor: issuer2!.did, currency: 'THB', amount: 500_00 }));
const I2 = await connect(issuer2!, 1);
await step('the successor assumed the obligations', I2.send('issuer.assume', { id: (succ as unknown as { id: string }).id }));
await step('the issuing party revoked the document by its status tag', I.c.send('document.revoke', { tag: hashId({ status: 'vectors-run' }) }));

await step('the verifier revoked the passport', V.send('passport.revoke', { id: passport(stranger!.did, 'person').credential.id }));

// equivocation: a validator's stake, two votes for different blocks at one step
const W4 = await connect(v4!, 3);
await step('open issuance to validator 4', I.c.send('issue', { currency: 'THB', amount: 1_000_00, to: v4!.did }));
await step('validator 4\'s stake in favor of the accreditor', W4.send('stake.lock', { currency: 'THB', amount: 500_00, beneficiary: accreditor!.did, purpose: 'validator' }));
const vote = (b: string) => signVote(v4!, { chain: g.chain, kind: 'precommit', height: 1_000_000, round: 0, block: hashId({ b }) });
await step('equivocation of validator 4: the role is removed, the stake seized', St.send('validator.equivocation', { votes: [vote('a'), vote('b')] } as unknown as Json));

// key rotation: the network learns of it from a signature by the new set and writes it to the state (the key_rotation leaf)
rotateKeys(stranger!, NEXT, { now: new Date() });
await step('an outsider rotated their keys and announced it to the network', St.send('keys.rotate', {}));

// wait until node 0 has executed everything, and stop the network
await new Promise(r => setTimeout(r, 4000));
const height = nodes[0]!.state.height;
clients.forEach(c => c.close()); nodes.forEach(n => n.stop());
const lines = readFileSync(dir + 'n0/blocks.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l).block as Block).filter(b => b.height <= height);

// execute from genesis as an independent implementation would: first the proofs, then the block
let s: State = genesisState(g);
const blocks: unknown[] = [];
for (const b of lines) {
  const proven = new Set<HashId>();
  for (const t of b.txs) if (needsProof(t) && await txProofOk(t)) proven.add(txId(t));
  const r = verifyBlock(s, b, b.time, x => proven.has(x));
  if (!r.ok) throw new Error('block ' + b.height + ': ' + r.error);
  blocks.push({ height: b.height, block_id: blockId(b), block: b, results: r.exec.results.map(x => ({ id: x.id, type: b.txs.find(t => txId(t) === x.id)!.type, ok: x.ok, code: x.code })), state_root: b.state });
  s = r.exec.state;
}
const leaves = stateLeaves(s);
const kinds = [...new Set(leaves.map(l => String((l.k as unknown[])[0])))].sort();
const sample = kinds.map(kd => leaves.find(l => String((l.k as unknown[])[0]) === kd)!).map(l => ({ ...l, path_hex: toHex(keyPath(l.k)), hash_hex: toHex(leafHash(l)) }));
const pick = (kd: string) => leaves.find(l => String((l.k as unknown[])[0]) === kd)!.k as unknown[];
await Bun.write(out, JSON.stringify({
  description: 'Accord: the Accord network, a live network of 4 nodes — shielded wallets, an anonymous sender, shielded escrow with a dispute, a hidden review ticket, audit copies, documents, an issuer\'s successor, key rotation, equivocation. See spec/12-network.md',
  keys: names.map((n, i) => ({ ...row(n, 0xe0 + i, ks[i]!), ...(n === 'stranger' ? { next_seed_hex: toHex(NEXT) } : {}) })),
  genesis: g,
  story,
  checks: ['execute all blocks in order from genesis; before a block, check the proofs of shielded and anonymous operations (UltraHonk, circuits transfer / lock / claim / ratelimit); the results and state_root of each block match',
    'the operations contain no did of Alice, Bob, the seller or the arbiter where they are hidden (shielded operations, the anonymous sender)',
    'the root after the last block is root; the leaves are one of each kind; the proofs of presence and absence match root'],
  blocks,
  state_root: {
    root: lines.at(-1)!.state,
    leaf_count: leaves.length,
    kinds,
    leaves: sample,
    proofs: [...['pescrow', 'nullifier', 'member', 'equivocation', 'audit_copy', 'holding', 'use', 'doc_revoked', 'key_rotation', 'succession', 'ticket_tree', 'ticket', 'ticket_root', 'ticketed', 'redemption', 'stake', 'pool'].filter(k => kinds.includes(k)).map(k => ({ name: k, proof: stateProof(s, pick(k) as never) })),
      { name: 'no such nullifier (absence)', proof: stateProof(s, ['nullifier', '0x' + '0'.repeat(63) + '1'] as never) }],
  },
}, null, 1) + '\n');
console.log('written:', out.pathname, 'blocks:', lines.length, 'with operations:', blocks.length, 'leaves:', leaves.length, 'kinds:', kinds.join(' '));
await shutdownZk();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
