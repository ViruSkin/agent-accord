import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, type KeyPair } from 'accord-core';
import { ChainNode, ChainClient, Wallet, stateHash, shutdownZk, type Peer } from '../src/index.ts';
import { world, passport, caughtUp } from './helpers.ts';

const dir = new URL('../.test-data/anon/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(4);
const nodes: ChainNode[] = [];
const peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: W.g, keys: W.nodes[i]!, port: 0, peers: [...peers], timeouts: { propose: 2000, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); nodes.forEach(n => n.stop()); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i]!.url, k, W.g.chain); clients.push(c); return c; };
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); await w.attach(c); return { c, w }; };
const txsOf = async () => (await caughtUp(nodes[0]!, nodes), await Bun.file(dir + 'n0/blocks.jsonl').text()).trim().split('\n').flatMap(l => JSON.parse(l).block.txs) as { type: string; from: string; body: Record<string, unknown> }[];

const alice = generateKeyPair(), bob = generateKeyPair();
let A: Awaited<ReturnType<typeof wallet>>, B: Awaited<ReturnType<typeof wallet>>;

describe('anonymous sender: limit by passport with a proof', () => {
  test('the passport is in the list — shielded spends go without the sender\'s did', async () => {
    const v = await connect(W.verifier, 1);
    await v.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const I = await wallet(W.issuerA, 0);
    A = await wallet(alice, 1); B = await wallet(bob, 2);
    // Alice's limit from the passport is 3 operations per minute (the verifier set it so)
    const pp = passport(W.verifier, alice.did, 'person', { ops: { burst: 3, per_min: 3 } });
    expect((await A.w.enroll(pp)).ok).toBe(true);
    expect(A.w.anonymous).toBe(true);
    // the same passport cannot be enrolled in the list twice (otherwise the limit would double)
    const again = await A.c.send('passport.enroll', { ...pp, secret_hash: '0x' + '1'.padStart(64, '0') } as never);
    expect(again.error).toContain('already in the list');
    expect((await I.w.mintTo(A.w.address, 1_000_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 1_000_00);
    const r = await A.w.send(B.w.address, 100_00, 'THB');
    expect(r).toMatchObject({ ok: true });
    await B.w.waitBalance('THB', 100_00);
    const tx = (await txsOf()).filter(t => t.type === 'shield.transfer').at(-1)!;
    expect(tx.from).not.toBe(alice.did);
    expect(JSON.stringify(tx).includes(alice.did)).toBe(false);
    expect(tx.body.rl).toBeDefined();
  }, 120_000);

  test('no more than the limit per minute passes — even with new keys', async () => {
    // the second and third operations of this minute pass
    expect((await A.w.send(B.w.address, 10_00, 'THB')).ok).toBe(true);
    const third = await A.w.send(B.w.address, 10_00, 'THB');
    // the minute may have changed in the middle — then the third passes too, and we check the limit by repeating a tag
    expect(third.ok).toBe(true);
    // the wallet itself will not allow a fourth; forge it: repeat the tag k = 0 with a new one-time key
    // two operations with one tag (k = 2) in one minute — different one-time keys, but the second hits the limit
    let t1, t2;
    do {
      t1 = await A.w.rateLimited('transfer', { to: bob.did, currency: 'THB', amount: 1 }, generateKeyPair(), 2);
      t2 = await A.w.rateLimited('transfer', { to: bob.did, currency: 'THB', amount: 1 }, generateKeyPair(), 2);
    } while ((t1.body as { rl: { inputs: { epoch: number } } }).rl.inputs.epoch !== (t2.body as { rl: { inputs: { epoch: number } } }).rl.inputs.epoch);
    await A.c.sendTx(t1);
    const res = await A.c.sendTx(t2);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('limit');
  }, 120_000);

  test('a limit proof cannot be moved to another operation', async () => {
    const good = await A.w.rateLimited('transfer', { to: bob.did, currency: 'THB', amount: 1 }, generateKeyPair(), 2);
    const k = generateKeyPair();
    const { signTx } = await import('../src/tx.ts');
    const stolen = signTx(k, { chain: W.g.chain, type: 'transfer', body: { to: k.did, currency: 'THB', amount: 2, rl: (good.body as { rl: unknown }).rl } as never });
    const res = await A.c.sendTx(stolen);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('another operation');
    await Promise.all(nodes.map(n => new Promise<void>(r => { if (n.height >= nodes[0]!.height) r(); else n.onBlock(() => { if (n.height >= nodes[0]!.height) r(); }); })));
    expect(new Set(nodes.map(n => stateHash(n.state))).size).toBe(1);
  }, 60_000);

  test('passport revocation: the leaf leaves the list, old proofs do not pass — neither the revoked one\'s nor the others\'', async () => {
    const bp = passport(W.verifier, bob.did, 'person');
    expect((await B.w.enroll(bp)).ok).toBe(true);
    // proofs built before the revocation (over the old list root)
    const aliceOld = await A.w.rateLimited('transfer', { to: bob.did, currency: 'THB', amount: 1 }, generateKeyPair(), 0);
    const bobOld = await B.w.rateLimited('transfer', { to: alice.did, currency: 'THB', amount: 1 }, generateKeyPair(), 0);
    // the verifier revokes Alice's passport
    const v = await connect(W.verifier, 3);
    const aliceId = (nodes[0]!.state.passports[alice.did]!.key).split('#')[1]!;
    const gone = new Promise<void>(r => A.c.on(e => { if (e.kind === 'member' && BigInt(e.leaf as string) === 0n) r(); }));
    expect((await v.send('passport.revoke', { id: aliceId })).ok).toBe(true);
    await gone;
    expect(A.w.anonymous).toBe(false);
    expect((await A.c.sendTx(aliceOld)).error).toContain('unknown list');
    // Bob's old proof does not pass either, a new one does (up to the money check)
    expect((await B.c.sendTx(bobOld)).error).toContain('unknown list');
    const bobNew = await B.w.rateLimited('transfer', { to: alice.did, currency: 'THB', amount: 1 }, generateKeyPair(), 1);
    expect((await B.c.sendTx(bobNew)).error).toContain('insufficient');
    // without the anonymous list Alice can still pay — but now under her did
    const r = await A.w.send(B.w.address, 5_00, 'THB');
    expect(r.ok).toBe(true);
    const last = (await txsOf()).filter(t => t.type === 'shield.transfer').at(-1)!;
    expect(last.from).toBe(alice.did);
  }, 120_000);
});
