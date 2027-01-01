import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, signFact, signMeeting, hashId, type KeyPair, type Json } from 'accord-core';
import { ChainNode, ChainClient, Wallet, commitAmount, stateHash, shutdownZk, type Peer, type PlanPublic, type LineOpening } from '../src/index.ts';
import { caughtUp, world, passport } from './helpers.ts';

const dir = new URL('../.test-data/pescrow/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(4);
const nodes: ChainNode[] = [];
const peers: Peer[] = [];
for (let i = 0; i < 4; i++) { const n = new ChainNode({ dir: dir + 'n' + i, genesis: W.g, keys: W.nodes[i]!, port: 0, peers: [...peers], timeouts: { propose: 2000, vote: 800, step: 200 } }); nodes.push(n); peers.push({ did: n.did, url: n.url }); }
const clients: ChainClient[] = [];
afterAll(async () => { clients.forEach(c => c.close()); nodes.forEach(n => n.stop()); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const connect = async (k: KeyPair, i = 0) => { const c = await ChainClient.connect(nodes[i]!.url, k, W.g.chain); clients.push(c); return c; };
const wallet = async (k: KeyPair, i = 0) => { const c = await connect(k, i); const w = new Wallet(k); await w.attach(c); return { c, w }; };
/** Wait for a shielded escrow event at the client (by subscription). */
const when = (c: ChainClient, kind: string, index?: number) => new Promise<void>(r => c.on(e => { const ch = e.change as { kind: string; index?: number } | undefined; if (e.kind === 'pescrow' && ch?.kind === kind && (index === undefined || ch.index === index)) r(); }));

const alice = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair(), arbiter = generateKeyPair(), insurer = generateKeyPair();
let A: Awaited<ReturnType<typeof wallet>>, S: Awaited<ReturnType<typeof wallet>>, C: Awaited<ReturnType<typeof wallet>>, I: Awaited<ReturnType<typeof wallet>>;

const plan = (ms: number): PlanPublic => ({ payer: 'buyer',
  payouts: [
    { to: 'seller', amount_from: { fact: 'picked', by: 'seller', field: 'amount' }, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
    { to: 'carrier', release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms } }] } },
  ],
  refund_all: { all: [{ deadline: { ms: 6000 } }, { not: { fact: 'handed_over', by: 'seller' } }] } });

/** One-time keys of the deal's roles: there are no participants' dids on the network. */
async function deal() {
  const kb = generateKeyPair(), ks = generateKeyPair(), kc = generateKeyPair();
  const [cb, cs, cc] = await Promise.all([connect(kb, 1), connect(ks, 2), connect(kc, 3)]);
  return { kb, ks, kc, cb, cs, cc, keys: { buyer: kb.did, seller: ks.did, carrier: kc.did }, id: hashId({ deal: crypto.randomUUID() }) };
}
const lineCm = (id: string, i: number) => nodes[0]!.state.pescrows[id]!.lines[i]!.cm;

describe('shielded escrow: claimed by whoever is entitled', () => {
  test('buying goods by weight: lock, facts, payout at a deadline; the nodes do not see amounts or people', async () => {
    const v = await connect(W.verifier, 1);
    await v.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    I = await wallet(W.issuerA, 0);
    A = await wallet(alice, 1); S = await wallet(shop, 2); C = await wallet(courier, 3);
    await A.c.must('passport.bind', passport(W.verifier, alice.did, 'person') as never);
    expect((await I.w.mintTo(A.w.address, 2_000_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 2_000_00);

    const d = await deal();
    const lock = await A.w.lockEscrow(d.kb, { escrow: d.id, plan: plan(1500), keys: d.keys, currency: 'THB', lines: [{ cap: 1_500_00, to: S.w.address }, { cap: 80_00, to: C.w.address }] });
    expect(lock.ok).toBe(true);
    await A.w.waitBalance('THB', 420_00);
    await caughtUp(nodes[0]!, nodes);
    expect(A.w.balance('THB')).toBe(420_00);
    // the recipients check that the money really is locked for them
    const [os, oc] = lock.openings as [LineOpening, LineOpening];
    expect(Wallet.checkOpening(os, lineCm(d.id, 0))).toBe(true);
    expect(Wallet.checkOpening(oc, lineCm(d.id, 1))).toBe(true);
    expect(Wallet.checkOpening({ ...os, cap: 1_600_00 }, lineCm(d.id, 0))).toBe(false);
    // on the network: neither amounts nor people's dids
    await caughtUp(nodes[2]!, nodes);
    const e = nodes[2]!.state.pescrows[d.id]!;
    const text = JSON.stringify(e);
    for (const x of [alice.did, shop.did, courier.did]) expect(text.includes(x)).toBe(false);
    for (const x of ['150000', '8000']) expect(text).not.toMatch(new RegExp(`(?<![\\w-])${x}(?![\\w-])`));   // as a value, not as digits of a random string

    // the shop picked ฿1 420 worth (the amount is hidden in the fact) and handed it over; the courier delivered; the buyer is silent
    const amt = commitAmount(1_420_00);
    await d.cs.must('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'picked', data: { amount: amt.cm } }) as never });
    // an amount is named once: the network will not let it be changed near the end of the objection period (ADR 0106)
    expect((await d.cs.send('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'picked', data: { amount: commitAmount(1_500_00).cm } }) as never })).error).toMatch(/already named/);
    await d.cs.must('shield.escrow.fact', { fact: signFact(d.ks, { agreement: d.id as never, role: 'seller', event: 'handed_over' }) as never });
    const released0 = when(d.cs, 'released', 0), released1 = when(d.cc, 'released', 1);
    await d.cc.must('shield.escrow.fact', { fact: signFact(d.kc, { agreement: d.id as never, role: 'carrier', event: 'delivered' }) as never });
    await Promise.all([released0, released1]);       // the deadline came by itself — a block without operations

    // it cannot be claimed early or in the wrong way; the right way works
    const wrong = await S.w.claimLine(d.ks, { opening: os, line: 0, mode: 0 });   // without the amount from the fact
    expect(wrong.ok).toBe(false);
    expect(await S.w.claimLine(d.ks, { opening: os, line: 0, mode: 0, src: amt })).toMatchObject({ ok: true });
    expect((await C.w.claimLine(d.kc, { opening: oc, line: 1, mode: 0 })).ok).toBe(true);
    const again = await C.w.claimLine(d.kc, { opening: oc, line: 1, mode: 0 });
    expect(again.error).toContain('already claimed');

    await S.w.waitBalance('THB', 1_420_00); await C.w.waitBalance('THB', 80_00); await A.w.waitBalance('THB', 500_00);
    expect(S.w.balance('THB')).toBe(1_420_00);
    expect(C.w.balance('THB')).toBe(80_00);
    expect(A.w.balance('THB')).toBe(500_00);       // 420 of change + 80 of the weight difference
    await caughtUp(nodes[1]!, nodes);
    expect(nodes[1]!.state.pescrows[d.id]!.state).toBe('closed');
  }, 120_000);

  test('the shop did not hand over the goods — at the deadline everything is refunded to the buyer', async () => {
    const d = await deal();
    const lock = await A.w.lockEscrow(d.kb, { escrow: d.id, plan: plan(3600_000), keys: d.keys, currency: 'THB', lines: [{ cap: 300_00, to: S.w.address }, { cap: 50_00, to: C.w.address }] });
    expect(lock.ok).toBe(true);
    expect(A.w.balance('THB')).toBe(150_00);
    const r0 = when(d.cb, 'refundable', 0), r1 = when(d.cb, 'refundable', 1);
    await Promise.all([r0, r1]);
    // the recipient cannot claim a line to be refunded as a payout
    expect((await S.w.claimLine(d.ks, { opening: lock.openings[0]!, line: 0, mode: 0 })).ok).toBe(false);
    for (const op of lock.openings) expect((await A.w.claimLine(d.kb, { opening: op, line: op.index, mode: 1 })).ok).toBe(true);
    await A.w.waitBalance('THB', 500_00);
    expect(A.w.balance('THB')).toBe(500_00);
    await Promise.all(nodes.map(n => caughtUp(n, nodes)));
    expect(new Set(nodes.map(n => stateHash(n.state))).size).toBe(1);
  }, 120_000);

  test('a dispute with an arbiter and insurance: the parties\' deposits, a ruling with hidden amounts, the loser pays', async () => {
    const R = await wallet(arbiter, 0), N = await wallet(insurer, 1);
    for (const [w, sum] of [[S, 200_00], [N, 2_000_00], [A, 2_000_00]] as const) expect((await I.w.mintTo(w.w.address, sum, 'THB')).ok).toBe(true);
    await S.w.waitBalance('THB', 1_420_00 + 200_00); await N.w.waitBalance('THB', 2_000_00); await A.w.waitBalance('THB', 2_500_00);
    const kb = generateKeyPair(), ks = generateKeyPair(), kc = generateKeyPair(), ka = generateKeyPair(), ki = generateKeyPair();
    const [cb, cs, cc, ca, ci] = await Promise.all([kb, ks, kc, ka, ki].map((k, i) => connect(k, i % 4))) as [ChainClient, ChainClient, ChainClient, ChainClient, ChainClient];
    const keys = { buyer: kb.did, seller: ks.did, carrier: kc.did, arbiter: ka.did, insurer: ki.did };
    const id = hashId({ deal: crypto.randomUUID() });
    const ruling = { fact: 'ruling', by: 'arbiter' };
    const ok = { any: [{ fact: 'received', by: 'buyer' }, ruling] };
    const p: PlanPublic = { payer: 'buyer',
      payouts: [
        { to: 'seller', amount_from: { fact: 'ruling', by: 'arbiter', field: 'seller' }, release: ok },
        { to: 'carrier', amount_from: { fact: 'ruling', by: 'arbiter', field: 'carrier' }, release: ok },
        { to: 'arbiter', from_deposits: true, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
        { to: 'insurer', from_deposit: 'seller', release: ok },
        { to: 'seller', from_deposit: 'insurer', amount_from: { fact: 'ruling', by: 'arbiter', field: 'indemnity' }, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
      ],
      refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] },
      forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' }, dispute_event: 'dispute' };
    const before = { a: A.w.balance('THB'), s: S.w.balance('THB'), c: C.w.balance('THB'), r: R.w.balance('THB'), n: N.w.balance('THB') };

    const lk = await A.w.lockEscrow(kb, { escrow: id, plan: p, keys, currency: 'THB', lines: [{ cap: 1_500_00, to: S.w.address }, { cap: 80_00, to: C.w.address }] });
    expect(lk.ok).toBe(true);
    // the shop puts in the arbiter's fee and the insurance premium; the insurer puts in the cover
    const ds = await S.w.depositEscrow(ks, { escrow: id, role: 'seller', currency: 'THB', lines: [{ payout: 2, cap: 100_00, to: R.w.address }, { payout: 3, cap: 30_00, to: N.w.address }] });
    expect(ds.ok).toBe(true);
    const di = await N.w.depositEscrow(ki, { escrow: id, role: 'insurer', currency: 'THB', lines: [{ payout: 4, cap: 1_500_00, to: S.w.address }] });
    expect(di.ok).toBe(true);
    // one cannot back someone else's payout
    expect((await N.w.depositEscrow(ki, { escrow: id, role: 'insurer', currency: 'THB', lines: [{ payout: 3, cap: 30_00, to: N.w.address }] })).ok).toBe(false);
    await cs.must('shield.escrow.fact', { fact: signFact(ks, { agreement: id as never, role: 'seller', event: 'handed_over' }) as never });
    // the wrong thing arrived: the buyer opens a dispute and puts in the arbiter's fee
    const db = await A.w.depositEscrow(kb, { escrow: id, role: 'buyer', currency: 'THB', lines: [{ payout: 2, cap: 100_00, to: R.w.address }] });
    expect(db.ok).toBe(true);
    await cb.must('shield.escrow.fact', { fact: signFact(kb, { agreement: id as never, role: 'buyer', event: 'dispute' }) as never });
    // ruling: 0 to the shop, everything to the courier, no indemnity, the losing shop pays the arbiter; the amounts are hashes
    const zero = commitAmount(0), full = commitAmount(80_00), none = commitAmount(0);
    const released = new Promise<void>(r => { let n = 0; cb.on(e => { if (e.kind === 'pescrow' && ['released', 'refundable'].includes((e.change as { kind: string }).kind) && ++n === 6) r(); }); });
    await ca.must('shield.escrow.fact', { fact: signFact(ka, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: zero.cm, carrier: full.cm, indemnity: none.cm, forfeit: ['seller'] } }) as never });
    await released;
    await caughtUp(nodes[0]!, nodes);
    const e = nodes[0]!.state.pescrows[id]!;
    expect(e.lines.map(l => l.state)).toEqual(['released', 'released', 'released', 'released', 'released', 'refundable']);
    expect(JSON.stringify(e).includes('8000')).toBe(false);
    // the ruling is final: the network does not accept a second one
    await expect(ca.must('shield.escrow.fact', { fact: signFact(ka, { agreement: id as never, role: 'arbiter', event: 'ruling', data: { seller: full.cm, carrier: zero.cm, indemnity: none.cm, forfeit: ['carrier'] } }) as never })).rejects.toThrow(/second ruling/);

    // everyone claims their own
    const [o0, o1] = lk.openings as [LineOpening, LineOpening];
    const [ofee, oprem] = ds.openings as [LineOpening, LineOpening];
    const claims = await Promise.all([
      A.w.claimLine(kb, { opening: o0, line: 0, mode: 0, src: zero }),             // 0 to the shop — the remainder goes to the buyer
      C.w.claimLine(kc, { opening: o1, line: 1, mode: 0, src: full }),
      R.w.claimLine(ka, { opening: ofee, line: 2, mode: 0 }),                       // to the arbiter — from the shop's deposit
      N.w.claimLine(ki, { opening: oprem, line: 3, mode: 0 }),
      N.w.claimLine(ki, { opening: di.openings[0]!, line: 4, mode: 0, src: none }), // no indemnity — the cover goes back to the insurer
      A.w.claimLine(kb, { opening: db.openings[0]!, line: 5, mode: 1 }),            // the buyer's deposit is refunded
    ]);
    expect(claims.map(c => c.error)).toEqual([null, null, null, null, null, null]);
    await A.w.waitBalance('THB', before.a - 80_00);
    await R.w.waitBalance('THB', 100_00); await N.w.waitBalance('THB', before.n + 30_00); await C.w.waitBalance('THB', before.c + 80_00);
    expect(A.w.balance('THB') - before.a).toBe(-80_00);
    expect(S.w.balance('THB') - before.s).toBe(-130_00);
    expect(C.w.balance('THB') - before.c).toBe(80_00);
    expect(R.w.balance('THB') - before.r).toBe(100_00);
    expect(N.w.balance('THB') - before.n).toBe(30_00);
    await caughtUp(nodes[3]!, nodes);
    expect(nodes[3]!.state.pescrows[id]!.state).toBe('closed');
  }, 240_000);
});

describe('meeting proof (ADR 0012)', () => {
  test('boarding with the passenger\'s signature: with someone else\'s signature the fact is not accepted, with the passenger\'s key there is a payout', async () => {
    expect((await I.w.mintTo(A.w.address, 500_00, 'THB')).ok).toBe(true);
    await A.w.waitBalance('THB', 500_00);
    const kp = generateKeyPair(), kcar = generateKeyPair();
    const ccar = await connect(kcar, 2);
    const id = hashId({ deal: crypto.randomUUID() });
    const met = { cosigned: { fact: 'met', by: 'car', with: 'passenger' } };
    const p: PlanPublic = { payer: 'passenger', payouts: [{ to: 'car', release: met }], refund_all: { all: [{ deadline: { ms: 60_000 } }, { not: met }] } };
    expect((await A.w.lockEscrow(kp, { escrow: id, plan: p, keys: { passenger: kp.did, car: kcar.did }, currency: 'THB', lines: [{ cap: 300_00, to: S.w.address }] })).ok).toBe(true);
    const fact = (data: Json) => signFact(kcar, { agreement: id as never, role: 'car', event: 'met', data }) as never;
    // the car signed the "meeting" itself instead of the passenger — not accepted
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kcar, { role: 'passenger', escrow: id }) as unknown as Json }) })).ok).toBe(false);
    // a token from another deal — not accepted either
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kp, { role: 'passenger', escrow: hashId({ other: 1 }) }) as unknown as Json }) })).ok).toBe(false);
    await caughtUp(nodes[0]!, nodes);
    expect(nodes[0]!.state.pescrows[id]!.done[0]).toBeUndefined();
    const released = when(ccar, 'released');
    expect((await ccar.send('shield.escrow.fact', { fact: fact({ cosign: signMeeting(kp, { role: 'passenger', escrow: id }) as unknown as Json }) })).ok).toBe(true);
    await released;
    await caughtUp(nodes[0]!, nodes);
    expect(nodes[0]!.state.pescrows[id]!.done[0]).toBe('released');
  }, 60_000);
});
