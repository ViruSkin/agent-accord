// Rules of tenders (ADR 0168): one owner — one competitor, questions, low prices, experience, items, a commission, changes of the contract, subcontractors, joint
// purchases, and an enterprise whose large money goes only to winners. Every test is a tender of its own.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type AuctionLot, type BidOutcome, type HashId } from '../../accord-core/src/index.ts';
import { shutdownZk, type Party } from '../../accord-chain/src/index.ts';
import type { FoundTender, Supplier } from '../../accord-node/examples/supply/supplier.ts';
import type { Procurement, TenderPlan } from '../../accord-agent/examples/supply/buyer.ts';
import { Judge, type JudgeTask } from '../../accord-agent/examples/supply/judge.ts';
import { TenderControl } from '../../accord-agent/examples/enterprise/tender-control.ts';
import { enterpriseCharter } from '../../accord-agent/examples/enterprise/enterprise.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { indexTopic, monthOf, ownerGroups } from '../../accord-node/examples/supply/profile.ts';
import { ownersOf } from '../../accord-verifier/examples/works-registry/policy.ts';
import { startSupplyWorld, type SupplyWorld } from '../src/supply-world.ts';
import { CUR } from '../src/works-world.ts';

const person = (number: string) => ({ person: { country: 'TH', number } });
// Quick Pack and Twin Pack belong to the same person, one of them through a holding; neither says so
const owners = { 'Quick Pack': [{ ...person('A'), share: 100 }], 'Twin Pack': [{ organization: 'Holding', share: 60 }, { ...person('B'), share: 40 }], Holding: [{ ...person('A'), share: 80 }, { ...person('C'), share: 20 }], 'Cheap Pack': [{ ...person('D'), share: 100 }] };
let W: SupplyWorld, me: Agent, p: Procurement, quick: Supplier, twin: Supplier, cheap: Supplier;
const closed = (x: Party, id: string) => new Promise<void>(r => { const look = () => { if (x.deal(id)?.closed) { off(); r(); } }, off = x.on(look); look(); });
const url = (s: Supplier) => s.node.config().public_url!;
const how = () => ({ chain: W.w.chain, arbiters: W.w.arbiters });
const outcome = (s: Supplier, lot: AuctionLot) => new Promise<BidOutcome>(r => s.bidder.onOutcome(o => { if (s.bidder.bid(o.deal)?.lot === lot.lot) r(o); }));
const found = (s: Supplier, lot: AuctionLot) => new Promise<FoundTender>(r => { const w = s.watchTenders(W.board, [], t => { if (t.lot.lot === lot.lot) { w.close(); r(t); } }); });
const DAY = 86_400_000;
const base = (): TenderPlan => ({ title: 'A leaflet', description: 'Two sides', category: 'printing', unit: 'work', quantity: 1, per: 1, batches: { count: 1, every_ms: 60_000, lead_ms: 60_000 }, late: { tiers: [{ after_ms: 0, bp: 1_000 }], drop_ms: 60_000 }, accept_ms: 30_000,
  guarantee: { supplier_bp: 1_000, buyer_bp: 500 }, require: [], currency: CUR, max_price: 100_000, min_price: 100, deposit: 5_000, close_ms: 14_000, reveal_ms: 6_000, pay_ms: 90_000 });
type Offer = [Supplier, { price: number; values?: Record<string, number>; proposal?: { text: string } }];
const bids = async (lot: AuctionLot, offers: Offer[], pr = p) => {
  const outs = offers.map(([s]) => outcome(s, lot));
  await Promise.all(offers.map(async ([s, o]) => s.bid(await found(s, lot), { ...o, ...how() })));
  const r = await Promise.all(outs);
  await pr.whenDecided(lot.lot);
  return r.map(o => { if (!o.ok) throw new Error(JSON.stringify(o)); return o; });
};
const batchOf = async (s: Supplier, contract: HashId, k: number, id: HashId, by?: string) => { await s.until(() => s.batch(contract, k) === id); const r = await s.handIn(id, { summary: `part ${k}`, ...(by ? { by: by as never } : {}) }); expect(r.error ?? null).toBe(null); };
const accepted = async (a: { agent: Agent; p: Procurement }, id: HashId) => { await new Promise<void>(r => { const look = () => { if (a.agent.party!.deal(id)?.facts.some(f => f.event === 'delivered')) { off(); r(); } }, off = a.agent.party!.on(look); look(); }); await a.p.accept(id); await closed(a.agent.party!, id); };

beforeAll(async () => {
  W = await startSupplyWorld(new URL(`../.test-data/supply-rules${process.env.PART ?? ''}/`, import.meta.url).pathname, { owners });
  ({ agent: me, p } = await W.buyer('Anan', 5_000_000));
  quick = await W.supplier('Quick Pack', ['food_packaging']); twin = await W.supplier('Twin Pack', ['food_packaging'], true); cheap = await W.supplier('Cheap Pack');
}, 60_000);
afterAll(async () => { W?.stop(); await shutdownZk(); });

test('owners are found through other organizations; bids are linked also through a third one', () => {
  expect(ownersOf(owners, 'Twin Pack').map(d => d.number)).toEqual(['A', 'B']);
  const g = ownerGroups({ a: ['x'], b: ['x', 'y'], c: ['y'], d: ['z'], e: [] });
  expect([g.a === g.b && g.b === g.c, Object.keys(g).length]).toEqual([true, 3]);
});

test('one owner: only the best of its bids takes part, without a penalty; a question is answered to everybody without the name of who asked', async () => {
  const lot = await p.open(W.board, { ...base(), quantity: 2, shares: [50, 50] }), t = await found(cheap, lot), q = new Promise<{ id: string; text: string }>(r => p.onQuestion(r));
  const heard = new Promise<{ question: string; answer: string }>(r => quick.watchAnswers(W.board, t, r));
  await cheap.ask(t, 'Is glossy paper all right?');
  const asked = await q;
  expect(JSON.stringify(asked)).not.toContain(cheap.did);
  await p.answer(asked.id, 'Yes, 150 g or more');
  expect(await heard).toEqual({ question: 'Is glossy paper all right?', answer: 'Yes, 150 g or more' });
  const [a, b, c] = await bids(lot, [[quick, { price: 30_000 }], [twin, { price: 20_000 }], [cheap, { price: 40_000 }]]);
  expect([a!.won, b!.won, c!.won]).toEqual([false, true, true]);                               // the second place is not for the same owner
  expect((a as { related?: string }).related).toBe(p.auction.winner(lot.lot, 0)!.deal);
  const id = p.result(lot.lot)!.bids.find(x => x.amount === 30_000)!.deal;
  await closed(quick.node.party!, id);
  expect((quick.node.closure(id as HashId) as unknown as { forfeit: string[] }).forfeit).toEqual([]);     // the deposit is back
});

test('items with their own prices, a low price needs a larger guarantee; the price goes by the index; more at the same price', async () => {
  const month = monthOf(Date.now()), issuer = me.party!, q0 = quick.node.party!.wallet.balance(CUR);
  expect((await issuer.post(indexTopic('paper', month), { value: 105 })).error ?? null).toBe(null);
  const { unit: _, quantity: __, per: ___, ...rest } = base();
  const lot = await p.open(W.board, { ...rest, items: [{ title: 'Leaflets', unit: 'pcs', quantity: 1_000, per: 100 }, { title: 'Posters', unit: 'pcs', quantity: 20, per: 10 }], low: { bp: 7_000, guarantee_bp: 3_000 }, extra_bp: 1_000, one_owner: false,
    index: { issuer: me.did, series: 'paper', base: 100, cap_bp: 1_000 } });
  const [a] = await bids(lot, [[quick, { price: 20_000, values: { item_0: 1_000, item_1: 5_000 } }], [twin, { price: 40_000, values: { item_0: 2_000, item_1: 10_000 } }], [cheap, { price: 50_000, values: { item_0: 3_000, item_1: 10_000 } }]]);
  expect(a!.won).toBe(true);
  const id = await p.sign(lot.lot, 0, { url: url(quick) });
  expect(p.contract(id).price).toMatchObject({ per_prices: [1_000, 5_000], total: 20_000, supplier: 6_000, low: true });
  const one = await p.order(id, 0), sum = (x: HashId) => me.party!.deal(x)!.lines.filter(l => l).length;
  expect(sum(one)).toBeGreaterThan(0);
  await expect(p.orderExtra(id, [200, 0])).rejects.toThrow('10% above');
  await expect(p.orderExtra(id, [50, 0])).rejects.toThrow('whole lots');
  const more = await p.orderExtra(id, [100, 0]);
  await expect(p.orderExtra(id, [100, 0])).rejects.toThrow('above the contract');
  await batchOf(quick, id, 0, one); await batchOf(quick, id, 1, more);
  await accepted({ agent: me, p }, one); await accepted({ agent: me, p }, more);
  await Promise.all([p.finish(id), quick.finish(id)]);                                       // every guarantee is back: what is left is the price
  await Promise.race([quick.node.party!.wallet.waitUntil(() => quick.node.party!.wallet.balance(CUR) === q0 + 22_050), Bun.sleep(20_000)]);
  expect(quick.node.party!.wallet.balance(CUR) - q0).toBe(22_050);                             // 20,000 and 1,000, each by the index of 105
});

test('experience is proven by closed deals: whoever has none does not take part', async () => {
  const first = await p.open(W.board, base());
  await bids(first, [[quick, { price: 10_000 }]]);
  const id = await p.sign(first.lot, 0, { url: url(quick) }), work = await p.order(id, 0);
  await batchOf(quick, id, 0, work); await accepted({ agent: me, p }, work);
  await closed(quick.node.party!, work);
  const lot = await p.open(W.board, { ...base(), experience: { deals: 1, within_ms: DAY } });
  await expect(found(cheap, lot).then(t => cheap.bid(t, { price: 5_000, ...how() }))).rejects.toThrow('experience is required: 1 deals, shown 0');
  const [a] = await bids(lot, [[quick, { price: 20_000 }]]);
  expect(a!.won).toBe(true);
});

test('a commission: sees proposals without names and prices, its points are in the network before the reveal, the better one wins though it is dearer', async () => {
  const tasks: ((t: JudgeTask) => void)[] = [], js: { j: Judge; url: string; task: Promise<JudgeTask> }[] = [];
  for (const [i, name] of ['Mali', 'Niran'].entries()) {
    let j!: Judge;
    const task = new Promise<JudgeTask>(r => { tasks[i] = r; }), b = await W.buyer(name, 1_000, a => { j = new Judge(a, { whom: d => d === me.did, onTask: t => tasks[i]!(t) }); return j.handlers(); });
    js.push({ j, url: b.url, task });
  }
  const lot = await p.open(W.board, { ...base(), judges: { who: js.map(x => ({ did: x.j.agent.did, url: x.url })), ms: 15_000 }, score: { price: 4_000, criteria: [{ name: 'design', weight: 6_000, best: 10, worst: 0, judged: true }] } });
  const all = bids(lot, [[quick, { price: 60_000, proposal: { text: 'an elephant' } }], [cheap, { price: 30_000, proposal: { text: 'just text' } }]]);
  await Promise.all(js.map(async x => {
    const t = await x.task;
    expect(JSON.stringify(t.bids)).not.toMatch(/did:|Pack|60000|30000/);
    await x.j.give(lot.lot, Object.fromEntries(t.bids.map(b => [b.commit, { design: b.text === 'an elephant' ? 9 : 1 }])));
  }));
  const [a, b] = await all;
  expect([a!.won, b!.won]).toEqual([true, false]);
  expect(p.result(lot.lot)!.bids.every(x => x.judged!.length === 2)).toBe(true);
});

test('a joint purchase: one tender, each buyer has its own contract at the same price; a part of the work goes to a subcontractor the buyer has agreed to', async () => {
  const other = await W.buyer('Boon', 1_000_000), plan = { ...base(), unit: 'pcs', quantity: 1_000, per: 100, max_price: 10_000, subcontract: true as const, require: [{ claim: 'cert_food_packaging', title: 'a certificate for food packaging' }] };
  const d = p.draft({ ...plan, buyers: [{ did: me.did, share: 70 }, { did: other.agent.did, share: 30 }] });
  await expect(p.announce(W.board, d)).rejects.toThrow('each signs its consent');
  const lot = await p.announce(W.board, p.consented(d, other.agent.did, other.p.agree(d)));
  await bids(lot, [[quick, { price: 2_000 }]]);
  const [mine, theirs] = [await p.sign(lot.lot, 0, { url: url(quick) }), await other.p.signJoint(lot, { did: me.did, url: p.o.publicUrl }, 0, { url: url(quick) })];
  expect([p.contract(mine).price.total, other.p.contract(theirs).price.total]).toEqual([14_000, 6_000]);
  await quick.until(() => quick.contracts()[theirs]);
  await expect(quick.subcontract(theirs, { did: cheap.did, url: url(cheap) }, 'cutting')).rejects.toThrow('do not take part');
  await quick.subcontract(theirs, { did: twin.did, url: url(twin) }, 'cutting');
  const work = await other.p.order(theirs, 0);
  await expect(batchOf(quick, theirs, 0, work, cheap.did)).rejects.toThrow('has not agreed to this subcontractor');
  await batchOf(quick, theirs, 0, work, twin.did);
  await accepted(other, work);
});

describe('an enterprise under tender control', () => {
  test('without a tender only up to the threshold in a period; above it only the winner of a tender that was open is paid, and only by its bid', async () => {
    await W.w.acceptPassports();
    let control!: TenderControl, id = '';
    const [dir, acc, ctl] = [await W.buyer('Pim', 1_000), await W.buyer('Krit', 1_000), await W.buyer('Control', 1_000, a => { control = new TenderControl(a, { purse: () => id, open_ms: 8_000 }); return control.handlers(); })];
    const all = [dir, acc, { agent: me, url: p.o.publicUrl }, ctl], m = (amount: number) => ({ amount, currency: CUR });
    for (const x of all) { await x.agent.enrollPassport(); x.agent.purses.online(x.url); }
    const who = (name: string, x: { agent: Agent; url: string }) => ({ name, did: x.agent.did, url: x.url });
    const plan = { name: 'Supplies', directors: [who('Pim', dir)], accountants: [who('Krit', acc)], buyers: [{ member: who('Anan', all[2]!), alone: m(2_000), per: { count: 2, ms: DAY } }], one_signature: m(5_000), tender: { control: who('Control', ctl), above: m(10_000), period_ms: 30 * DAY } };
    expect(() => enterpriseCharter({ ...plan, one_signature: m(7_000) })).toThrow('more than the threshold');
    dir.agent.purses.propose(enterpriseCharter(plan));
    await Promise.all(all.slice(1).map(async x => { const q = await x.agent.purses.until(() => x.agent.purses.questions().find(q => q.title.includes('invites you'))); await x.agent.purses.answer((q as { id: string }).id, true); }));
    [id] = await Promise.all(all.map(x => x.agent.purses.until(() => x.agent.purses.ids()[0]))) as [string];
    expect((await me.purses.put(id, m(200_000))).error ?? null).toBe(null);
    await Promise.all(all.map(x => x.agent.party!.purseWallet(id).waitUntil(() => x.agent.purses.balance(id, CUR) === 200_000)));
    await control.start();
    p.o.control = { did: ctl.agent.did, url: ctl.url };
    await expect(me.purses.pay(id, me.payTo(), m(50_000), 'trust me')).rejects.toThrow('only the winner of a tender is paid');
    const purse = { purse: id, title: 'leaflets' };
    const short = await p.open(W.board, { ...base(), close_ms: 7_000 });                          // announced, but nobody had the time
    await bids(short, [[quick, { price: 60_000 }]]);
    await expect(p.sign(short.lot, 0, { url: url(quick), onBehalf: purse })).rejects.toThrow('too short a time');
    const lot = await p.open(W.board, base());
    await bids(lot, [[quick, { price: 60_000 }]]);
    const c = await p.sign(lot.lot, 0, { url: url(quick), onBehalf: purse }), work = await p.order(c, 0);
    await me.party!.purseWallet(id).waitUntil(() => me.purses.balance(id, CUR) <= 200_000 - 60_000);
    await batchOf(quick, c, 0, work); await accepted({ agent: me, p }, work);
    control.stop();
  });
});
