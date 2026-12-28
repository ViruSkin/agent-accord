import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, signFact, signQuote, withSeat, type KeyPair, type Json } from 'accord-core';
import { ChainNode, Party, Wallet, arbiterSeat, drawKey, signTx, shutdownZk, type PlanPublic, type DealEvent } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/draw/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });

describe('a role filled by lot (spec 12 §Drawing a role)', () => {
  test('the lot does not depend on the order of the candidates and differs between deals', () => {
    const keys = [1, 2, 3].map(() => generateKeyPair().did), random = hashId({ r: 1 });
    const got = new Set(Array.from({ length: 60 }, (_, i) => { const id = hashId({ i }); expect(drawKey([...keys].reverse(), random, id)).toBe(drawKey(keys, random, id)); return drawKey(keys, random, id); }));
    expect(got.size).toBe(3);
  });

  test('a dispute: the network draws the arbiter in the next block; only the drawn one rules and takes the fee', async () => {
    const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const B = await open(generateKeyPair(), 'buyer'), S = await open(generateKeyPair(), 'shop');
    const arbiterKeys = [generateKeyPair(), generateKeyPair()];
    const R = [await open(arbiterKeys[0]!, 'arb0'), await open(arbiterKeys[1]!, 'arb1')];
    expect((await issuer.wallet.mintTo(B.address, 2_000_00, 'THB')).ok).toBe(true);
    await B.wallet.waitBalance('THB', 2_000_00);

    const quotes = R.map((r, i) => signQuote(r.keys, { to: B.did, profile: 'arbiter/v0', request: {}, ttlMs: 60_000,
      terms: { fee: { amount: 50_00 + i, currency: 'THB' }, tariff: { currency: 'THB', brackets: [{ upto: null, fee: 50_00 + i }] }, deal_key: r.dealKey('q').did } as unknown as Json }));
    const seat = arbiterSeat(quotes);
    const ks = S.dealKey('s'), kb = B.dealKey('b'), id = hashId({ deal: crypto.randomUUID() });
    S.bind('s', id); B.bind('b', id);
    const ruling = { fact: 'ruling', by: 'arbiter' };
    const plan = withSeat<PlanPublic>({ payer: 'buyer', payouts: [
      { to: 'seller', amount_from: { ...ruling, field: 'seller' }, release: { any: [{ fact: 'received', by: 'buyer' }, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { fact: 'received', by: 'buyer' } },
    ], refund_all: { deadline: { ms: 3600_000 } }, dispute_event: 'disputed' }, seat);
    const keys = { buyer: kb.did, seller: ks.did, arbiter: seat.did };
    expect((await B.lock(id, { plan, keys, currency: 'THB', lines: [{ cap: 1_000_00, to: S.address }] })).ok).toBe(true);

    // before a dispute nobody holds the role: neither a candidate nor whoever has the seat's key (all the parties do)
    const asArbiter = async (k: KeyPair) => { const f = signFact(k, { agreement: id as never, role: 'arbiter', event: 'ruling', data: {} }); return B.client.sendTx(signTx(k, { chain: W.g.chain, type: 'shield.escrow.fact', body: { fact: f, openings: {} } as unknown as Json })); };
    for (const k of [seat.keys, R[0]!.dealKey('q'), R[1]!.dealKey('q')]) expect((await asArbiter(k)).ok).toBe(false);
    // the fee can be put up before the lot: it goes to the seat
    expect((await B.deposit(id, 'buyer', 'THB', [{ payout: 1, cap: seat.fee.amount, to: seat.pay_to }])).ok).toBe(true);

    expect((await B.fact(id, 'buyer', 'disputed')).ok).toBe(true);
    const at = node.state.height, drawn = await B.drawn(id, 'arbiter');
    const win = R.findIndex(r => r.dealKey('q').did === drawn), lose = 1 - win;
    expect(win).toBeGreaterThanOrEqual(0);
    expect(node.state.height).toBeGreaterThanOrEqual(at);
    expect(node.state.pescrows[id]!.drawing).toBeUndefined();

    // each candidate learns the deal from the agreement; the place is only for the drawn one
    for (const r of R) { r.bind('q', id); r.expectTerms(id, { plan: plan as unknown as Json, keys, currency: 'THB' }); }
    await expect(R[lose]!.takeSeat(id, seat.keys)).rejects.toThrow(/lot has not fallen/);
    await R[win]!.takeSeat(id, seat.keys);
    expect(R[win]!.deal(id)!.lines[1]!.opening!.cap).toBe(seat.fee.amount);
    expect((await asArbiter(R[lose]!.dealKey('q'))).ok).toBe(false);
    expect((await asArbiter(seat.keys)).ok).toBe(false);

    // the drawn arbiter restarts and still knows its place
    R[win]!.close();
    const A = await open(arbiterKeys[win]!, `arb${win}`);
    const released = when(B, e => e.escrow === id && e.kind === 'released' && e.change.index === 1), closed = when(B, e => e.escrow === id && e.kind === 'closed');
    // a party with the seat's key tries to take the fee
    const line = node.state.pescrows[id]!.lines[1]!, op = A.deal(id)!.lines[1]!.opening!;
    expect((await A.fact(id, 'arbiter', 'ruling', {}, { seller: { value: 300_00, to: [S.did, B.did] } })).ok).toBe(true);
    await released;
    const thief = new Wallet(B.keys, B.wallet, 0, seat.keys.secretKey);
    await thief.attach(B.client);
    const steal = await thief.claimLine(kb, { opening: op, line: 1, mode: 0 });
    expect(steal.ok).toBe(false);
    expect(steal.error).toMatch(/drawn key|already claimed/);
    await closed;
    await A.wallet.waitBalance('THB', seat.fee.amount); await S.wallet.waitBalance('THB', 300_00); await B.wallet.waitBalance('THB', 2_000_00 - 300_00 - seat.fee.amount);
    expect(line.state).toBeDefined();
    expect(thief.balance('THB')).toBe(0);
    const c = node.state.pescrows[id]!.closure as { keys: Record<string, string>; ruled: boolean };
    expect(c.ruled).toBe(true);
    expect(c.keys.arbiter).toBe(drawn);
  }, 180_000);
});
