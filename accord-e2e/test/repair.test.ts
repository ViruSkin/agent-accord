// End-to-end "repairs and dry cleaning" scenarios (repair/v0, ADR 0108): someone else's item is with the workshop under its deposit, the price after
// inspection is decided by the client, on "ready" the agent checks the amount on the event; overcharging — a dispute, not returned — the item's value.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { proximityPair, type HashId, type Did } from '../../accord-core/src/index.ts';
import { commitAmount, type Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Workshop } from '../../accord-node/examples/repair/workshop-service.ts';
import { quoteRepair, orderRepair, meetWorkshop, fetchEstimate, decide, acceptRepair, isCovered, watchRepairs, type RepairNotice } from '../../accord-agent/examples/repair/repair.ts';

// roomy deadlines, so a busy machine does not run into them; the scenarios about a deadline shorten theirs
const roomy = { handover_ms: 100_000, return_ms: 200_000, pickup_ms: 100_000, claim_ms: 4_000 }, timing = { ...roomy };
let w: World, shop: Workshop, url: string, off: () => void;
const notices: RepairNotice[] = [], waiting = new Set<() => void>();
const bal = (p: Party) => p.wallet.balance(CUR);
const waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const until = (p: Party, ok: () => boolean) => new Promise<void>(r => { if (ok()) return r(); const o = p.on(() => { if (ok()) { o(); r(); } }); });
const photos = (n: string) => [`sha256:${n.repeat(64).slice(0, 64)}`];

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/repair/', import.meta.url).pathname, buyerFunds: 3_000_000 });
  const o = await w.org('workshop', { legal_name: 'Kata Shoe & Bag Repair' }, n => {
    shop = new Workshop(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, currency: CUR, inspection: 10_000, max_value: 1_000_000, limit: (_i, work) => work === 'gold plating' ? null : 150_000, timing });
    return { behavior: shop.behavior(), extra: shop.handlers() };
  });
  url = o.url;
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.mint(shop.node.payTo(), 2_000_000); await shop.node.party!.wallet.waitBalance(CUR, 2_000_000);
  off = watchRepairs(w.agent, n => { notices.push(n); for (const f of [...waiting]) f(); });
}, 240_000);
afterAll(() => { off?.(); w?.stop(); });

const me = () => w.agent.party!, them = () => shop.node.party!;
const quote = (item: string, value = 400_000, work = 'new sole') => quoteRepair(w.agent, { did: shop.did as Did, url }, { item, work, value, max: 200_000, arbiters: w.buyerArbiters });
/** The contract and handing over the item; balances are before the contract. */
async function handOver(item: string, short: Partial<typeof timing> = {}) {
  Object.assign(timing, roomy, short);
  await Promise.all([me().idle(), them().idle()]);
  const a0 = bal(me()), s0 = bal(them());
  const q = await quote(item), id = await orderRepair(w.agent, q, { chain: w.chain });
  await until(me(), () => isCovered(w.agent, id));
  shop.handoverAct(id, { photos: photos('a'), defects: ['scratch on the heel'] });
  const [door, phone] = proximityPair();
  const [r] = await Promise.all([shop.takeIn(id, door), meetWorkshop(w.agent, id, 'handover', a => a.defects.length === 1, phone)]);
  expect(r.ok).toBe(true);
  return { id, q, a0, s0 };
}
async function agree(id: HashId, price: number, ok: boolean) {
  expect((await shop.estimate(id, { work: 'new sole and stitching', price, ready_by: '2027-01-05' })).ok).toBe(true);
  await until(me(), () => (me().deal(id)?.facts ?? []).some(f => f.event === 'estimate'));
  const e = await fetchEstimate(w.agent, id);
  expect(e.price).toBe(price);
  await decide(w.agent, id, e, ok);
  await until(them(), () => shop.decided(id) === ok);
}
async function takeHome(id: HashId) {
  shop.returnAct(id, { photos: photos('b'), defects: ['scratch on the heel'], done: 'sole replaced' });
  const [door, phone] = proximityPair();
  const [r] = await Promise.all([shop.giveBack(id, door), meetWorkshop(w.agent, id, 'return', (a, before) => a.defects.length === before!.defects.length, phone)]);
  expect(r.ok).toBe(true);
}
const noticed = (id: HashId, kind: RepairNotice['kind']) => new Promise<RepairNotice>(r => { const f = () => { const n = notices.find(x => x.id === id && x.kind === kind); if (n) { waiting.delete(f); r(n); } }; waiting.add(f); f(); });

describe('repairs', () => {
  test('refusals before the contract: more than the person is ready to pay; the workshop is not liable for such an item; does not do such work', async () => {
    await expect(quoteRepair(w.agent, { did: shop.did, url }, { item: 'boots', work: 'new sole', value: 100_000, max: 50_000, arbiters: w.buyerArbiters })).rejects.toThrow('more than');
    await expect(quote('diamond bag', 9_000_000)).rejects.toThrow('liable');
    await expect(quote('boots', 100_000, 'gold plating')).rejects.toThrow('do not do');
  });

  test('agreed to the price after inspection: the workshop gets it, the rest of the limit and the deposit for the item come back at once', async () => {
    const { id, a0, s0 } = await handOver('leather boots');
    await expect(shop.estimate(id, { work: 'all new', price: 160_000, ready_by: '2027-01-05' })).rejects.toThrow('above the limit');
    await agree(id, 90_000, true);
    expect((await shop.ready(id)).ok).toBe(true);
    await noticed(id, 'ready');
    await takeHome(id);
    await acceptRepair(w.agent, id);
    await Promise.all([waitBal(me(), a0 - 90_000), waitBal(them(), s0 + 90_000)]);
  });

  test('declined the price: the item is back, payment only for the inspection; stayed silent after the return — settlement after the period', async () => {
    const { id, a0, s0 } = await handOver('old suitcase');
    await agree(id, 140_000, false);
    expect((await shop.ready(id)).ok).toBe(true);
    await takeHome(id);
    await Promise.all([waitBal(me(), a0 - 10_000), waitBal(them(), s0 + 10_000)]);
  });

  test('ready, but the item is not picked up: the work is paid after the period, the workshop\'s deposit is released', async () => {
    const { id, a0, s0 } = await handOver('umbrella', { pickup_ms: 5_000 });
    await agree(id, 30_000, true);
    expect((await shop.ready(id)).ok).toBe(true);
    await Promise.all([waitBal(me(), a0 - 30_000), waitBal(them(), s0 + 30_000)]);
  });
});

describe('cheating and loss', () => {
  test('"ready" with an inflated amount — the agent disputes at that very moment; the arbiter awards the agreed one, the workshop pays', async () => {
    const { id, q, a0, s0 } = await handOver('silk dress');
    await agree(id, 50_000, true);
    await shop.node.fact(id, 'ready', {}, 'workshop', { price: { value: 150_000, to: [w.agent.did, shop.did], commit: commitAmount(150_000) } });
    expect((await noticed(id, 'overcharge')).reason).toBe('the workshop named 150000, agreed 50000');
    const drawn = await w.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    expect((await arb.rule(id, { amounts: { price: 50_000, value: 0 }, forfeit: ['workshop'], reason: 'the estimate and the consent in the network — 50 000' })).ok).toBe(true);
    await Promise.all([waitBal(me(), a0 - 50_000), waitBal(them(), s0 + 50_000 - q.arbiter.fee.amount)]);
  });

  test('not returned by the deadline: the item\'s value goes to the client, the work is not paid', async () => {
    const { id, a0, s0 } = await handOver('camera', { return_ms: 60_000 });
    await noticed(id, 'lost');                                          // a one-shot trigger of the network at the deadline
    await Promise.all([waitBal(me(), a0 + 400_000), waitBal(them(), s0 - 400_000)]);
  });
});
