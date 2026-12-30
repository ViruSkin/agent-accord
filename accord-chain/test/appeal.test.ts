// An appeal against the drawn arbiter's ruling (spec 12 §Appeal, ADR 0164): the money waits, another arbiter is drawn, its ruling is the last one.
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, signFact, signQuote, withSeat, type KeyPair, type Json } from 'accord-core';
import { ChainNode, Party, arbiterSeat, signTx, shutdownZk, type PlanPublic } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/appeal/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const until = (p: Party, t: () => boolean) => new Promise<void>(r => { const off = p.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
let B: Party, S: Party, R: Party[];
beforeAll(async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  B = await open(generateKeyPair(), 'buyer'); S = await open(generateKeyPair(), 'shop');
  R = [await open(generateKeyPair(), 'arb0'), await open(generateKeyPair(), 'arb1')];
  for (const p of [B, S]) { await issuer.wallet.mintTo(p.address, 3_000_00, 'THB'); await p.wallet.waitBalance('THB', 3_000_00); }
}, 180_000);

const FEE = 50_00;
/** A disputed deal for 1000 in which the first arbiter has given the seller 300. */
async function ruled(appeal: { ms: number; judge_ms: number }) {
  const ref = crypto.randomUUID(), id = hashId({ deal: ref });
  const quotes = R.map(r => signQuote(r.keys, { to: B.did, profile: 'arbiter/v0', request: {}, ttlMs: 60_000,
    terms: { fee: { amount: FEE, currency: 'THB' }, tariff: { currency: 'THB', brackets: [{ upto: null, fee: FEE }] }, deal_key: r.dealKey(ref).did, appeal } as unknown as Json }));
  const seat = arbiterSeat(quotes);
  expect(seat.draw.appeal).toEqual(appeal);
  const kb = B.dealKey(ref), ks = S.dealKey(ref);
  B.bind(ref, id); S.bind(ref, id);
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const plan = withSeat<PlanPublic>({ payer: 'buyer', payouts: [
    { to: 'seller', amount_from: { ...ruling, field: 'seller' }, release: ruling },
    { to: 'arbiter', from_deposits: true, release: ruling },
  ], forfeit_from: { ...ruling, field: 'forfeit' }, refund_all: { deadline: { ms: 3600_000 } }, dispute_event: 'disputed' }, seat);
  const keys = { buyer: kb.did, seller: ks.did, arbiter: seat.did };
  expect((await B.lock(id, { plan, keys, currency: 'THB', lines: [{ cap: 1_000_00, to: S.address }] })).ok).toBe(true);
  expect((await B.deposit(id, 'buyer', 'THB', [{ payout: 1, cap: FEE, to: seat.pay_to }])).ok).toBe(true);
  expect((await B.fact(id, 'buyer', 'disputed')).ok).toBe(true);
  const sit = async () => {
    const key = await B.drawn(id, 'arbiter'), r = R.find(x => x.dealKey(ref).did === key)!;
    r.bind(ref, id); r.expectTerms(id, { plan: plan as unknown as Json, keys, currency: 'THB' });
    await r.drawn(id, 'arbiter', 10_000, key);
    await r.takeSeat(id, seat.keys);
    return r;
  };
  const first = await sit();
  expect((await first.fact(id, 'arbiter', 'ruling', { forfeit: ['buyer'] }, { seller: { value: 300_00, to: [S.did, B.did] } })).ok).toBe(true);
  await until(S, () => !!S.deal(id)?.standing);
  return { id, seat, first, sit, appeal: (p: Party, role: string, cap = FEE) => p.deposit(id, role, 'THB', [{ payout: 1, cap, to: seat.pay_to }], undefined, true) };
}
const bal = (p: Party) => p.wallet.balance('THB');

describe('appeal (spec 12 §Appeal)', () => {
  test('nobody appeals: the money waits and then moves by the ruling', async () => {
    const b = bal(B), s = bal(S), r = R.map(bal), d = await ruled({ ms: 4_000, judge_ms: 60_000 });
    expect(node.state.pescrows[d.id]!.lines.every(l => l.state === 'locked')).toBe(true);
    // while it waits nothing else is accepted
    const f = signFact(B.keyFor(d.id), { agreement: d.id as never, role: 'buyer', event: 'received', data: {} });
    expect((await B.client.sendTx(signTx(B.keyFor(d.id), { chain: W.g.chain, type: 'shield.escrow.fact', body: { fact: f, openings: {} } as unknown as Json }))).error).toMatch(/stands still/);
    await until(B, () => !!B.deal(d.id)?.closed);
    await S.wallet.waitBalance('THB', s + 300_00); await B.wallet.waitBalance('THB', b - 300_00 - FEE);
    await d.first.wallet.waitBalance('THB', r[R.indexOf(d.first)]! + FEE);
    expect((node.state.pescrows[d.id]!.closure as { appealed?: string }).appealed).toBeUndefined();
  }, 180_000);

  test('an appeal: the other arbiter rules, the first one keeps its fee', async () => {
    const b = bal(B), s = bal(S), r = R.map(bal), d = await ruled({ ms: 60_000, judge_ms: 120_000 });
    expect((await d.appeal(S, 'seller', FEE - 1)).error).toMatch(/no less/);
    expect((await d.appeal(S, 'seller')).ok).toBe(true);
    expect((await d.appeal(B, 'buyer')).error).toMatch(/no ruling that can be appealed/);
    const second = await d.sit();
    expect(second).not.toBe(d.first);
    expect((await d.first.fact(d.id, 'arbiter', 'ruling', {}, { seller: { value: 0, to: [S.did, B.did] } })).ok).toBe(false);
    expect((await second.fact(d.id, 'arbiter', 'ruling', { forfeit: ['buyer'] }, { seller: { value: 800_00, to: [S.did, B.did] } })).ok).toBe(true);
    await until(B, () => !!B.deal(d.id)?.closed);
    await S.wallet.waitBalance('THB', s + 800_00 - FEE); await B.wallet.waitBalance('THB', b - 800_00 - FEE);
    await d.first.wallet.waitBalance('THB', r[R.indexOf(d.first)]! + FEE); await second.wallet.waitBalance('THB', r[R.indexOf(second)]! + FEE);
    expect((node.state.pescrows[d.id]!.closure as { appealed?: string }).appealed).toBe(node.state.pescrows[d.id]!.appeal!.key);
  }, 180_000);

  test('the second arbiter is silent: the first ruling stands, the fee for the appeal comes back', async () => {
    const b = bal(B), s = bal(S), d = await ruled({ ms: 60_000, judge_ms: 3_000 });
    expect((await d.appeal(B, 'buyer')).ok).toBe(true);
    await until(B, () => !!B.deal(d.id)?.closed);
    await S.wallet.waitBalance('THB', s + 300_00); await B.wallet.waitBalance('THB', b - 300_00 - FEE);
    expect(node.state.pescrows[d.id]!.appeal!.outcome).toBe('lapsed');
  }, 180_000);
});
