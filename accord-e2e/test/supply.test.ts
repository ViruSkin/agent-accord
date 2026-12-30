// Purchases between enterprises and public procurement (ADR 0167, profile supply/v0): a tender with requirements and points, two winners, a
// sample, batches with a meeting, lateness, refusals and the award open to everybody, a buyer who does not conclude the contract.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(75_000);
import { AccordError, proximityPair, utf8, type AuctionLot, type BidOutcome, type HashId } from '../../accord-core/src/index.ts';
import { shutdownZk, type Party } from '../../accord-chain/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import type { FoundTender, Supplier } from '../../accord-node/examples/supply/supplier.ts';
import type { Procurement, TenderPlan } from '../../accord-agent/examples/supply/buyer.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { awardErrors, contractPlan, batchPlan, contractPrice, shareOf, tenderErrors, type Award, type TenderAbout } from '../../accord-node/examples/supply/profile.ts';
import { nodeSender } from '../../accord-node/examples/parcel/sender.ts';
import { acceptParcel, handParcel, quoteWay, receiveParcel, secured, sendParcel } from '../../accord-agent/examples/parcel/parcel.ts';
import { startSupplyWorld, type SupplyWorld } from '../src/supply-world.ts';
import { CUR } from '../src/works-world.ts';

let W: SupplyWorld, gateUrl: string, company: Node, me: Agent, p: Procurement, quick: Supplier, cheap: Supplier, plain: Supplier;
const bal = (x: Party) => x.wallet.balance(CUR);
const is = async (x: Party, v: number) => { await Promise.race([x.wallet.waitUntil(() => bal(x) === v), Bun.sleep(60_000)]); expect(bal(x)).toBe(v); };
const closed = (x: Party, id: string) => new Promise<void>(r => { const look = () => { if (x.deal(id)?.closed) { off(); r(); } }, off = x.on(look); look(); });
/** By any event of our deals (openings of lines come a moment after the event itself). */
const seen = (x: Party, ok: () => boolean) => new Promise<void>(r => { if (ok()) return r(); const off = x.on(() => { setTimeout(() => { if (ok()) { off(); r(); } }, 50); }); });
const step = (s: string) => { if (process.env.LOG) console.log('  ·', s); };
const url = (s: Supplier) => s.node.config().public_url!;
const outcome = (s: Supplier) => new Promise<BidOutcome>(r => s.bidder.onOutcome(r));
const base = (): TenderPlan => ({ title: 'Boxes for cookies', description: 'Cardboard with a window, food grade, 200 g', category: 'packaging', unit: 'pcs', quantity: 100_000, per: 1_000,
  batches: { count: 2, every_ms: 60_000, lead_ms: 60_000 }, late: { tiers: [{ after_ms: 0, bp: 1_000 }], drop_ms: 60_000 }, accept_ms: 30_000, guarantee: { supplier_bp: 1_000, buyer_bp: 500 },
  require: [{ claim: 'cert_food_packaging', title: 'a certificate for food packaging' }], delivery: 'supplier', place: 'Phuket', currency: CUR, max_price: 10_000, min_price: 1_000, deposit: 20_000, close_ms: 12_000, reveal_ms: 5_000, pay_ms: 90_000 });
const found = (s: Supplier, lot: () => AuctionLot | null) => new Promise<FoundTender>(r => { const w = s.watchTenders(W.board, [{ path: 'category', op: 'eq', value: 'packaging' }], t => { if (!lot() || t.lot.lot === lot()!.lot) { w.close(); r(t); } }); });
const how = () => ({ chain: W.w.chain, arbiters: W.w.arbiters });
const bring = async (s: Supplier, batch: HashId, files?: { name: string; data: Uint8Array }[]) => { const [gate, dock] = proximityPair(); const [r, t] = await Promise.all([s.deliver(batch, { summary: 'on pallets', link: gate, ...(files ? { files } : {}) }), p.receive(batch, dock)]); expect(t).not.toBeNull(); expect(r.error ?? null).toBe(null); };
/** The arbiter rules against the organizer as soon as it has the case. */
const rule = async (deal: HashId, reason: string) => {
  let r: { ok: boolean; error?: string | null } = { ok: false };
  for (let i = 0; i < 40 && !r.ok; i++) { r = await W.w.arbiter.a.rule(deal, { amounts: { deposit: 0 }, forfeit: ['organizer'], reason }).catch(e => ({ ok: false, error: (e as Error).message })); if (!r.ok) await Bun.sleep(250); }
  expect(r.error ?? null).toBe(null);
};

beforeAll(async () => {
  W = await startSupplyWorld(new URL(`../.test-data/supply${process.env.PART ?? ''}/`, import.meta.url).pathname);
  company = await W.company('Andaman Cookies');
  ({ agent: me, p, url: gateUrl } = await W.buyer('Anan', 5_000_000));
  quick = await W.supplier('Quick Pack', ['food_packaging']); cheap = await W.supplier('Cheap Pack', ['food_packaging']); plain = await W.supplier('Plain Boxes');
});
afterAll(async () => { W?.stop(); await shutdownZk(); });

test('the plans are accepted by the network; quantities add up; a crooked tender is not opened', () => {
  const about = { v: 0, shares: [60, 40], ...base() } as unknown as TenderAbout;
  expect([shareOf(about, 0), shareOf(about, 1)]).toEqual([[[30_000], [30_000]], [[20_000], [20_000]]]);
  expect([0, 1, 2].flatMap(i => shareOf({ ...about, quantity: 101_000, shares: [34, 33, 33], batches: { ...about.batches, count: 3 } }, i).flat()).reduce((x, y) => x + y)).toBe(101_000);
  expect(contractPlan(about, contractPrice(about, 0, CUR, { amount: 5_000 }), 1).payouts).toHaveLength(3);
  expect(batchPlan(about, 1).payouts).toHaveLength(3);
  const lot = { lot: 'x', currency: CUR, min_price: 1, max_price: 2, reverse: true, deposit: 1, closes_at: '', reveal_ms: 1, pay_ms: 1, about } as never as AuctionLot;
  expect(tenderErrors(lot)).toEqual(['shares: one for each winner, not growing, 100 in all']);
});

describe('a tender of an enterprise', () => {
  let lot: AuctionLot | null = null, a: HashId, b: HashId;
  test('suppliers hear of it at once; without the certificate — no; points decide, two winners get contracts in the name of the enterprise', async () => {
    await expect(p.open(W.board, { ...base(), for: company.did })).rejects.toThrow('no valid power of attorney');
    expect(await me.acceptPower(company.grantPower(me.did, { profiles: ['supply'], roles: ['buyer'] }, { ttlMs: 86_400_000 }))).toBe(true);
    const heard = [quick, cheap, plain].map(s => found(s, () => lot));
    await Bun.sleep(500);
    lot = await p.open(W.board, { ...base(), for: company.did, shares: [60, 40], sample_ms: 90_000, score: { price: 6_000, criteria: [{ name: 'lead_ms', weight: 4_000, best: 30_000, worst: 90_000 }] } });
    const [tq, tc, tp] = await Promise.all(heard);
    await expect(plain.bid(tp!, { price: 2_000, values: { lead_ms: 30_000 }, ...how() })).rejects.toThrow('a certificate for food packaging is required');
    await expect(plain.bid(tp!, { price: 2_000, values: { lead_ms: 30_000 }, ...how(), force: true })).rejects.toThrow('a certificate for food packaging is required');
    await expect(quick.bid(tq!, { price: 6_000, values: { lead_ms: 95_000 }, ...how() })).rejects.toThrow('within the limits');
    const outs = [quick, cheap].map(outcome);
    await Promise.all([quick.bid(tq!, { price: 6_000, values: { lead_ms: 30_000 }, ...how() }), cheap.bid(tc!, { price: 4_000, values: { lead_ms: 90_000 }, ...how() })]);
    const [oq, oc] = await Promise.all(outs);
    expect(oq).toMatchObject({ ok: true, won: true, price: 6_000, slot: 0 });                  // dearer, but three times sooner
    expect(oc).toMatchObject({ ok: true, won: true, price: 4_000, slot: 1 });
    await p.whenDecided(lot.lot);
    expect(p.winners(lot.lot)).toEqual([{ slot: 0, supplier: quick.did, price: 6_000 }, { slot: 1, supplier: cheap.did, price: 4_000 }]);
    a = await p.sign(lot.lot, 0, { url: url(quick), address: '12 Chao Fa Rd, gate 3' });
    b = await p.sign(lot.lot, 1, { url: url(cheap) });
    expect(me.deals.agreement(a)!.offer.principals!.buyer!.principal).toBe(company.did);
    expect(p.contract(a).price).toMatchObject({ total: 360_000, supplier: 36_000, buyer: 18_000 });
    expect(p.contract(b).price.total).toBe(160_000);
  });

  test('no batch before the sample is approved; a batch is delivered by a meeting and paid; the guarantees come back when both have finished', async () => {
    await quick.until(() => quick.contracts()[a]);
    await expect(p.order(a, 0)).rejects.toThrow('first the sample');
    const about = await quick.showSample(a, { summary: 'white, with a window', files: [{ name: 'lab.txt', data: utf8('migration test passed') }] });
    await me.party!.wallet.waitUntil(() => !!me.party!.deal(a)?.facts.some(f => f.event === 'sample'));
    const s = await p.sample(a);
    expect([s.about, s.files[0]!.name]).toEqual([about, 'lab.txt']);
    await p.approve(a, about);
    await quick.node.party!.wallet.waitUntil(() => !!quick.node.party!.deal(a)?.facts.some(f => f.event === 'approved'));
    await expect(p.order(a, 1)).rejects.toThrow('one after another');
    for (const k of [0, 1]) {
      const id = await p.order(a, k);
      await quick.until(() => quick.batch(a, k) === id);
      const q0 = quick.contracts()[a]!.acts.length;
      await bring(quick, id);
      expect(quick.contracts()[a]!.acts[q0]!.sample).toBe(about);
      await p.accept(id);
      await closed(me.party!, id);
    }
    await expect(p.order(a, 2)).rejects.toThrow('no such batch');
    await Promise.all([p.finish(a), quick.finish(a)]);
    await closed(me.party!, a);
    await is(quick.node.party!, 3_000_000 + 360_000);                                        // the whole price, every deposit is back
  });

  test('a supplier that withdraws loses its guarantee to the buyer', async () => {
    await Promise.all([me.party!.idle(), cheap.until(() => cheap.contracts()[b])]);
    expect((await cheap.withdraw(b, 'no cardboard')).error ?? null).toBe(null);
    await closed(me.party!, b);
    await is(cheap.node.party!, 3_000_000 - 16_000);
    await is(me.party!, 5_000_000 - 360_000 + 16_000);
  });
});

test('lateness costs the part known in advance, the rest is paid; a batch that does not come goes back in full', async () => {
  const m0 = bal(me.party!), q0 = bal(quick.node.party!);
  const lot = await p.open(W.board, { ...base(), batches: { count: 2, every_ms: 5_000, lead_ms: 5_000 }, late: { tiers: [{ after_ms: 0, bp: 1_000 }], drop_ms: 15_000 }, accept_ms: 12_000 });
  const t = await found(quick, () => lot), o = outcome(quick);
  await quick.bid(t, { price: 5_000, ...how() });
  expect(await o).toMatchObject({ ok: true, won: true });
  await p.whenDecided(lot.lot);
  const id = await p.sign(lot.lot, 0, { url: url(quick) }), first = await p.order(id, 0);
  await quick.until(() => quick.batch(id, 0) === first);
  await me.party!.wallet.waitUntil(() => !!me.party!.deal(first)?.lines.some(l => l?.payout === 1 && l.state !== 'locked'));      // the time has come, the batch has not
  await bring(quick, first);                                                                 // 50 × 5,000, a tenth is lost; the buyer is silent — accepted
  await closed(me.party!, first);
  const second = await p.order(id, 1);
  await quick.until(() => quick.batch(id, 1) === second);
  await closed(me.party!, second);
  await Promise.all([p.finish(id), quick.finish(id)]);
  await closed(me.party!, id);
  await is(quick.node.party!, q0 + 225_000);
  await is(me.party!, m0 - 225_000);
}, 110_000);

test('public procurement: a refusal is in the signed result with its reason; the award is open to everybody; no contract while the refusal is disputed, and none if it was wrong', async () => {
  const lot = await p.open(W.board, { ...base(), public: true, pay_ms: 60_000, standstill_ms: 25_000 });
  const [tp, tc] = await Promise.all([plain, cheap].map(s => found(s, () => lot))), outs = [plain, cheap].map(outcome);
  const [deal] = await Promise.all([plain.bid(tp!, { price: 2_000, ...how(), force: true }), cheap.bid(tc!, { price: 5_000, ...how() })]);
  const [op, oc] = await Promise.all(outs);
  expect(op).toMatchObject({ ok: true, won: false, refused: 'a certificate for food packaging is required' });
  expect(oc).toMatchObject({ ok: true, won: true, price: 5_000 });
  const q = { schema: 'supply', type: 'supply.award', filters: [] };
  const hit = await (async () => { for (let i = 0; i < 50; i++) { const h = (await me.searchEverywhere(q)).hits[0]; if (h) return h; await Bun.sleep(200); } throw new Error('no award'); })();
  const award = hit.record.body as unknown as Award;
  expect(awardErrors(me.did, lot, award)).toEqual([]);
  expect(award.bidders.map(b => b.name).sort()).toEqual(['Cheap Pack', 'Plain Boxes']);
  const tampered = JSON.parse(award.result); delete tampered.bids.find((b: { refused?: string }) => b.refused).refused;
  expect(awardErrors(me.did, lot, { ...award, result: JSON.stringify(tampered) })).not.toEqual([]);
  await expect(p.sign(lot.lot, 0, { url: url(cheap) })).rejects.toThrow('time to dispute');
  const c = await plain.disputeRefusal(lot.lot, 'we have the certificate');
  expect(JSON.stringify(c)).toContain('evidence');
  await me.party!.wallet.waitUntil(() => !!p.auction.state(lot.lot)?.disputes?.includes(deal));
  await expect(p.sign(lot.lot, 0, { url: url(cheap) })).rejects.toThrow('waits for the ruling');
  await rule(deal, 'the certificate is genuine');
  await closed(me.party!, deal);
  await expect(p.sign(lot.lot, 0, { url: url(cheap) })).rejects.toThrow('announced anew');
});

test('a buyer that does not conclude the contract with the winner does not get the bid deposit: the supplier disputes in time by itself', async () => {
  const lot = await p.open(W.board, { ...base(), pay_ms: 30_000 }), t = await found(quick, () => lot), o = outcome(quick);
  const deal = await quick.bid(t, { price: 5_000, ...how() });
  expect(await o).toMatchObject({ ok: true, won: true });
  await quick.node.party!.wallet.waitUntil(() => !!quick.node.party!.deal(deal)?.facts.some(f => f.event === 'disputed'));
  await rule(deal, 'the winner was ready');
  await closed(quick.node.party!, deal);
});

test('a delivery service brings a batch: the buyer signs for the parcel, and that delivers the batch; a buyer that takes the parcel and denies the batch gets a dispute', async () => {
  const courier = await W.courier('Flash'), from = nodeSender(quick.node), q0 = bal(quick.node.party!), c0 = bal(courier.node.party!);
  const lot = await p.open(W.board, base()), t = await found(quick, () => lot), o = outcome(quick);
  await quick.bid(t, { price: 5_000, ...how() });
  expect(await o).toMatchObject({ ok: true, won: true });
  await p.whenDecided(lot.lot);
  const id = await p.sign(lot.lot, 0, { url: url(quick) });
  await quick.until(() => quick.contracts()[id]);
  const send = async (k: number) => {
    const batch = await p.order(id, k);
    await quick.until(() => quick.batch(id, k) === batch);
    const way = await quoteWay(from, { legs: [{ did: courier.did, url: courier.node.config().public_url!, from: 'factory', to: 'gate' }], recipient: { did: me.did, url: gateUrl }, weight_g: 9_000, value: 250_000, max: 20_000, pickup_ms: 60_000 }, { arbiters: W.w.arbiters });
    const parcel = await sendParcel(from, way, W.w.chain), now = { seal: `Q-${k}`, weight_g: 9_000, defects: [] };
    quick.ship(batch, parcel, { summary: '50 cartons' });
    step('sent'); await seen(quick.node.party!, () => secured(from, parcel)); step('secured');
    const [a, b] = proximityPair(), taken = handParcel(from, parcel, now, a);
    await Bun.sleep(700);
    await Promise.all([taken, courier.take(parcel, b)]);
    await seen(courier.node.party!, () => courier.node.hasFact(parcel, 'passed', 'sender'));
    expect(me.party!.deal(batch)!.facts).toEqual([]);                                        // on the way: not delivered yet
    const [g, d] = proximityPair(), given = courier.give(parcel, now, g);
    await Bun.sleep(700);
    await Promise.all([given, receiveParcel(me, parcel, d, () => [])]); step('received');
    return batch;
  };
  const one = await send(0);
  await seen(me.party!, () => !!me.party!.deal(one)?.facts.some(f => f.event === 'delivered'));
  await p.accept(one);
  await is(quick.node.party!, q0 - 9_000 + 250_000 - 50_000 - quick.node.arbiterSeat(id)!.fee.amount);      // the fare is paid, the guarantees are still in the contract
  await is(courier.node.party!, c0 + 9_000);
  (p as unknown as { received: () => Promise<never> }).received = async () => { throw new AccordError('forbidden', 'nothing came'); };
  const two = await send(1);
  await seen(me.party!, () => !!me.party!.deal(two)?.facts.some(f => f.event === 'disputed' && f.role === 'supplier'));
  delete (p as unknown as { received?: unknown }).received;                                  // the next tests have an honest buyer again
}, 110_000);

test('the buyer collects: its own delivery service takes the batch at the supplier\'s, and that delivers it; the way is paid by the buyer', async () => {
  const courier = await W.courier('Kerry'), giver = nodeSender(quick.node), q0 = bal(quick.node.party!), c0 = bal(courier.node.party!);
  const lot = await p.open(W.board, { ...base(), delivery: 'buyer', batches: { count: 1, every_ms: 60_000, lead_ms: 60_000 } }), t = await found(quick, () => lot), o = outcome(quick);
  await quick.bid(t, { price: 5_000, ...how() });
  expect(await o).toMatchObject({ ok: true, won: true });
  await p.whenDecided(lot.lot);
  const id = await p.sign(lot.lot, 0, { url: url(quick) }), batch = await p.order(id, 0);
  await quick.until(() => quick.batch(id, 0) === batch);
  expect((await quick.ready(batch)).error ?? null).toBe(null);
  const way = await quoteWay(me, { sender: { did: quick.did, url: url(quick) }, legs: [{ did: courier.did, url: courier.node.config().public_url!, from: 'factory', to: 'gate' }], recipient: { did: me.did, url: gateUrl }, weight_g: 9_000, value: 450_000, max: 20_000, pickup_ms: 60_000 }, { arbiters: W.w.arbiters });
  const m0 = bal(me.party!), parcel = await sendParcel(me, way, W.w.chain), now = { seal: 'Q-9', weight_g: 9_000, defects: [] };
  step('sent'); await seen(me.party!, () => secured(me, parcel)); step('secured');
  await seen(quick.node.party!, () => !!quick.node.party!.deal(parcel));
  quick.ship(batch, parcel, { summary: '100 cartons' });
  const [a, b] = proximityPair(), taken = handParcel(giver, parcel, now, a);
  await Bun.sleep(700);
  await Promise.all([taken, courier.take(parcel, b)]);
  await seen(me.party!, () => !!me.party!.deal(batch)?.facts.some(f => f.event === 'delivered'));      // at the supplier's gate, not at ours
  await seen(courier.node.party!, () => courier.node.hasFact(parcel, 'passed', 'sender'));
  const [g, d] = proximityPair(), given = courier.give(parcel, now, g);
  await Bun.sleep(700);
  await Promise.all([given, receiveParcel(me, parcel, d, () => [])]);
  await Promise.all([p.accept(batch), acceptParcel(me, parcel)]);
  await closed(me.party!, batch);
  await Promise.all([p.finish(id), quick.finish(id)]);
  await is(quick.node.party!, q0 + 500_000);
  await is(courier.node.party!, c0 + 9_000);
  await is(me.party!, m0 - 9_000 + 25_000);                                                  // the fare; the guarantee is back
}, 110_000);

test('a service: nothing is delivered — the result is handed in with files, checked and paid', async () => {
  const { delivery: _, place: __, ...rest } = base(), q0 = bal(quick.node.party!);
  const lot = await p.open(W.board, { ...rest, title: 'A website', description: 'Five pages, two languages', unit: 'work', quantity: 1, per: 1, batches: { count: 1, every_ms: 60_000, lead_ms: 60_000 }, require: [], max_price: 100_000, min_price: 1_000 });
  const t = await found(quick, () => lot), o = outcome(quick);
  await quick.bid(t, { price: 50_000, ...how() });
  expect(await o).toMatchObject({ ok: true, won: true });
  await p.whenDecided(lot.lot);
  const id = await p.sign(lot.lot, 0, { url: url(quick) }), work = await p.order(id, 0);
  await quick.until(() => quick.batch(id, 0) === work);
  await expect(quick.deliver(work, { summary: 'x', link: proximityPair()[0] })).rejects.toThrow('nothing is delivered here');
  expect((await quick.handIn(work, { summary: 'the site is up', files: [{ name: 'site.txt', data: utf8('https://example.org') }] })).error ?? null).toBe(null);
  await seen(me.party!, () => !!me.party!.deal(work)?.facts.some(f => f.event === 'delivered'));
  expect((await p.handed(work)).files[0]!.name).toBe('site.txt');
  await p.accept(work);
  await closed(me.party!, work);
  await Promise.all([p.finish(id), quick.finish(id)]);
  await is(quick.node.party!, q0 + 50_000);
}, 110_000);
