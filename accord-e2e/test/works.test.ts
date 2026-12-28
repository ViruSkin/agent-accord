// End-to-end scenarios of the "contract works" sphere (ADR 0036, profile works/v0): finding a craftsman nearby and a remote
// contractor, an estimate by stages, a permit for the work, paying for stages into escrow, accepting a stage or the client's silence,
// stopping the work, an overdue stage, the result file checked against the act, a dispute about a stage and the arbiter's ruling; a preliminary
// agreement with earnest money (ADR 0079): the crew is booked in advance, the crew withdraws — the earnest money doubled, "stop" instead of a withdrawal
// does not bring the earnest money back.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { utf8, proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent, Hit, QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Contractor, Estimate } from '../../accord-node/examples/works/contractor-service.ts';
import { quoteWorks, orderWorks, continueWorks, payWorksRest as payRest, acceptStage, stopWorks, disputeWorks, reported, claimDefect, acceptFix, acceptOnSite, payWorksRest } from '../../accord-agent/examples/works/order.ts';
import { worksPlan } from '../../accord-node/examples/works/profile.ts';
import { startWorksWorld, CUR, type WorksWorld } from '../src/works-world.ts';
import { createMessageServer, type BidOutcome } from '../../accord-core/src/index.ts';
import { openTender, tenderBehavior, tenderWinner, settleTender } from '../../accord-agent/examples/works/tender.ts';

const timing = { day_ms: 8_000, grace_ms: 8_000, accept_ms: 6_000 };
const phuket = { lat_e6: 7_890_000, lon_e6: 98_300_000 };
let w: WorksWorld, me: Agent, somsak: Contractor, volt: Contractor, nopermit: Contractor, pixel: Contractor, paint: Contractor, build: Contractor, lab: Contractor, labPro: Contractor;
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
/** The role's own money is in the deal: already there or as soon as it arrives. */
const deposited = (p: Party, id: string, role: string) => (p.deal(id)?.lines ?? []).some(l => l?.funder === role) ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'deposit' && e.change.role === role);
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
const bal = (p: Party) => p.wallet.balance(CUR);
async function balanceIs(p: Party, v: number, ms = 120_000) { await Promise.race([p.wallet.waitUntil(() => bal(p) === v), new Promise(r => setTimeout(r, ms))]); expect(bal(p)).toBe(v); }
const quiet = () => Promise.all([me.party!, somsak.node.party!, pixel.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
const photos = (tag: string) => [1, 2].map(i => 'sha256:' + (tag + i).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a'));
const rub = (amount: number) => ({ amount, currency: CUR });

/** Estimates: a bathroom — three stages; wiring — two; design — two, the result as files. */
const bathroom: Estimate = ({ trade }) => trade === 'plumbing' ? [{ title: 'Replacing the kitchen tap', price: rub(2_500_00), days: 1, on_site: true }] : trade === 'tiling' ? [
  { title: 'Removing the old tiles', price: rub(4_000_00), days: 1 },
  { title: 'Running the pipes', price: rub(12_000_00), days: 1 },
  { title: 'Laying the tiles', price: rub(9_000_00), days: 1 }] : null;
const wiring: Estimate = ({ trade }) => trade === 'electric' ? [{ title: 'Wiring', price: rub(15_000_00), days: 1 }, { title: 'Electrical panel', price: rub(5_000_00), days: 1 }] : null;
const painting: Estimate = ({ trade, job }) => trade === 'painting' ? (job.startsWith('Also') ? [{ title: 'Painting the ceiling', price: rub(5_000_00), days: 1 }]
  : [{ title: 'Preparing the walls', price: rub(6_000_00), days: 1 }, { title: 'Painting', price: rub(14_000_00), days: 1 }]) : null;
const kitchen: Estimate = ({ trade }) => trade === 'tiling' ? [{ title: 'Demolition and rough work', price: rub(20_000_00), days: 1 }, { title: 'Finishing', price: rub(40_000_00), days: 1 }] : null;
/** A long job: five stages — three in the first deal, two in the continuation. */
const webapp: Estimate = ({ trade }) => trade === 'code' ? ['Prototype', 'Catalog', 'Cart', 'Payment', 'Launch'].map((title, i) => ({ title, price: rub((i + 1) * 1_000_00), days: 1 })) : null;
const design: Estimate = ({ trade }) => trade === 'design' ? [{ title: 'Three logo options', price: rub(20_000_00), days: 1 }, { title: 'Logo and brand identity', price: rub(30_000_00), days: 1 }] : null;

async function find(q: QueryTemplate, who: Contractor): Promise<Hit> {
  const { hits } = await me.searchEverywhere(q);
  const h = hits.find(x => x.author === who.did);
  if (!h) throw new Error('contractor not found');
  return h;
}
const tilers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'tiling' }], near: { ...phuket, radius_m: 20_000 } };
const designers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'design' }, { path: 'remote', op: 'eq', value: true }] };

/** A bathroom order with Somsak: estimate, agreement, payment for three stages; the contractor put up the guarantee for the arbiter. */
async function orderBathroom() {
  await quiet();
  const q = await quoteWorks(me, await find(tilers, somsak), { trade: 'tiling', job: 'Bathroom 4 m²: remove the tiles, reroute the pipes, new tiles', arbiters: w.arbiters });
  const id = await orderWorks(me, q, { chain: w.chain });
  await deposited(somsak.node.party!, id, 'contractor');
  await somsak.node.party!.idle();                                         // the contractor has already put up its deposit — balances can be measured
  return { q, id };
}
async function doStage(c: Contractor, id: HashId, k: number, o: Parameters<Contractor['stageAct']>[2] = { summary: 'done', photos: photos('s' + k) }) {
  c.stageAct(id, k, o);
  expect((await c.report(id, k)).ok).toBe(true);
  for (let i = 0; i < 50 && reported(me, id, k) === null; i++) await new Promise(r => setTimeout(r, 100));
}

beforeAll(async () => {
  w = await startWorksWorld({ dir: new URL('../.test-data/works/', import.meta.url).pathname, timing });
  somsak = await w.addContractor('Somsak', { kind: 'private', estimate: bathroom, services: [
    { trade: 'tiling', title: 'Tiling, turnkey bathrooms', price_from: rub(3_000_00), location: { lat_e6: 7_892_000, lon_e6: 98_302_000 }, radius_m: 15_000, remote: false },
    { trade: 'plumbing', title: 'Plumbing', price_from: rub(1_500_00), location: { lat_e6: 7_892_000, lon_e6: 98_302_000 }, radius_m: 15_000, remote: false }] });
  volt = await w.addContractor('Volt Electric', { kind: 'company', permits: ['electric'], estimate: wiring, services: [
    { trade: 'electric', title: 'Electrical work', price_from: rub(2_000_00), location: { lat_e6: 7_895_000, lon_e6: 98_305_000 }, radius_m: 20_000, remote: false }] });
  nopermit = await w.addContractor('Neighbor electrician', { kind: 'private', estimate: wiring, services: [
    { trade: 'electric', title: 'Cheap electrical work', price_from: rub(500_00), location: { lat_e6: 7_891_000, lon_e6: 98_301_000 }, radius_m: 5_000, remote: false }] });
  pixel = await w.addContractor('Pixel Studio', { kind: 'company', estimate: design, services: [
    { trade: 'design', title: 'Logos and brand identity', price_from: rub(10_000_00), remote: true }] });
  // a long job with a warranty (10% retention, in the continuation) and a preliminary agreement (earnest money 20% of the first stage)
  labPro = await w.addContractor('Code Lab Pro', { kind: 'company', estimate: webapp, warranty: { days: 2, fix_days: 1, bp: 1_000 }, earnest: { bp: 2_000, due_days: 2, counter_days: 1 }, funds: 2_000_000,
    services: [{ trade: 'code', title: 'Web applications with a warranty', price_from: rub(10_000_00), remote: true }] });
  lab = await w.addContractor('Code Lab', { kind: 'company', estimate: webapp, services: [{ trade: 'code', title: 'Web applications', price_from: rub(10_000_00), remote: true }] });
  // a painter with a warranty: 2 "days", 1 for the repair, 10% retention from the last stage
  paint = await w.addContractor('Kittisak Painting', { kind: 'private', estimate: painting, warranty: { days: 2, fix_days: 1, bp: 1_000 }, services: [
    { trade: 'painting', title: 'Painting walls', price_from: rub(2_000_00), location: { lat_e6: 7_893_000, lon_e6: 98_303_000 }, radius_m: 15_000, remote: false }] });
  // a crew that is booked in advance: earnest money 20% of the first stage, the balance in 2 "days", the counter-earnest within 1
  build = await w.addContractor('Andaman Build', { kind: 'company', estimate: kitchen, earnest: { bp: 2_000, due_days: 2, counter_days: 1 }, funds: 2_000_000, services: [
    { trade: 'tiling', title: 'Turnkey kitchen renovation, booking in advance', price_from: rub(10_000_00), location: { lat_e6: 7_894_000, lon_e6: 98_304_000 }, radius_m: 20_000, remote: false }] });
  me = await w.addClient('client', 50_000_000);
}, 300_000);
afterAll(() => w?.stop());

describe('1. search and permits', () => {
  test('a tiler nearby and a remote designer are found; an electrician without a permit gives no estimate, one with a permit does', async () => {
    expect(new Set((await me.searchEverywhere(tilers)).hits.map(h => h.author))).toEqual(new Set([somsak.did, build.did]));
    expect((await me.searchEverywhere(designers)).hits.map(h => h.author)).toEqual([pixel.did]);
    const electric: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'electric' }], near: { ...phuket, radius_m: 20_000 } };
    await expect(quoteWorks(me, await find(electric, nopermit), { trade: 'electric', job: 'Wiring in an apartment', arbiters: w.arbiters })).rejects.toThrow(/permit/);
    const q = await quoteWorks(me, await find(electric, volt), { trade: 'electric', job: 'Wiring in an apartment', arbiters: w.arbiters });
    expect(q.claims.permit_electric).toBe(true);
    expect(q.price.total.amount).toBe(20_000_00);
  });
});

describe('2. stages', () => {
  test('bathroom: a stage accepted, a stage accepted by silence, the last one accepted — the contractor gets the whole amount, the guarantee came back', async () => {
    const { q, id } = await orderBathroom();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    expect(q.terms.stages.map(s => s.title)).toEqual(['Removing the old tiles', 'Running the pipes', 'Laying the tiles']);
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    await balanceIs(somsak.node.party!, s0 + 4_000_00);                      // the stage is paid at once
    await doStage(somsak, id, 1);                                             // the client stays silent — accepted after accept_ms
    await balanceIs(somsak.node.party!, s0 + 16_000_00);
    const c = closed(me.party!, id);
    await doStage(somsak, id, 2);
    await acceptStage(me, id, 2);
    await c;
    await balanceIs(somsak.node.party!, s0 + 25_000_00 + q.arbiter.fee.amount);     // the guarantee for the arbiter came back
    await balanceIs(me.party!, m0);                                           // everything was locked when ordering
  });

  test('stopping after the first stage: undelivered stages are cancelled, the money for them goes to the client', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    const { id } = await orderBathroom();
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    const c = closed(me.party!, id);
    await stopWorks(me, id, 'changed our mind about the renovation');
    await c;
    await balanceIs(somsak.node.party!, s0 + 4_000_00);
    await balanceIs(me.party!, m0 - 4_000_00);
  });

  test('the first stage is overdue — everything back, the network\'s one-shot trigger on time', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    const { id } = await orderBathroom();
    await closed(me.party!, id);
    await balanceIs(me.party!, m0);
    await balanceIs(somsak.node.party!, s0);
  });
});

describe('3. remote work', () => {
  test('the result file is checked against the act: the agent does not accept a substituted file', async () => {
    await quiet();
    const m0 = bal(me.party!), p0 = bal(pixel.node.party!);
    const q = await quoteWorks(me, await find(designers, pixel), { trade: 'design', job: 'A logo for a coffee shop', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await deposited(pixel.node.party!, id, 'contractor');
    const v1 = utf8('<svg>three options</svg>');
    const act = pixel.stageAct(id, 0, { summary: 'three logo options', files: [{ name: 'concepts.svg', data: v1 }] });
    expect((await pixel.report(id, 0)).ok).toBe(true);
    for (let i = 0; i < 50 && reported(me, id, 0) === null; i++) await new Promise(r => setTimeout(r, 100));
    pixel.tamper(id, act.files[0]!.id, utf8('<svg>something else</svg>'));
    await expect(acceptStage(me, id, 0)).rejects.toThrow(/does not match the act/);
    pixel.tamper(id, act.files[0]!.id, v1);
    const got = await acceptStage(me, id, 0);
    expect(new TextDecoder().decode(got.files[0]!.data)).toBe('<svg>three options</svg>');
    const c = closed(me.party!, id);
    await doStage(pixel, id, 1, { summary: 'logo and identity', files: [{ name: 'logo.svg', data: utf8('<svg>logo</svg>') }] });
    await acceptStage(me, id, 1);
    await c;
    await balanceIs(pixel.node.party!, p0 + 50_000_00);
    await balanceIs(me.party!, m0 - 50_000_00);
  });
});

describe('4. arbiter', () => {
  test('a dispute about the second stage: the first is already paid, the ruling is half for the second, the third is not paid; the losing contractor pays', async () => {
    await quiet();
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!), a0 = bal(w.arbiter.a.node.party!);
    const { q, id } = await orderBathroom();
    await doStage(somsak, id, 0);
    await acceptStage(me, id, 0);
    await doStage(somsak, id, 1, { summary: 'the pipes are run', photos: photos('leak') });
    expect((await disputeWorks(me, id, 'the pipe under the sink leaks, the stage is half done')).status).toBe('open');
    const c = closed(me.party!, id);
    expect((await w.arbiter.a.rule(id, { amounts: { stage_2: 6_000_00, stage_3: 0 }, forfeit: ['contractor'], reason: 'the pipework is half done, the tiling has not started' })).ok).toBe(true);
    await c;
    const fee = q.arbiter.fee.amount;
    await balanceIs(w.arbiter.a.node.party!, a0 + fee);
    await balanceIs(somsak.node.party!, s0 + 4_000_00 + 6_000_00 - fee);
    await balanceIs(me.party!, m0 - 4_000_00 - 6_000_00);                       // the dispute deposit came back
  });
});

describe('5. warranty and change order', () => {
  const painters: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'painting' }], near: { ...phuket, radius_m: 20_000 } };
  const quietP = () => Promise.all([me.party!, paint.node.party!, w.arbiter.a.node.party!].map(p => p.idle()));
  /** Painting with a warranty: both stages are delivered and accepted; the retention is not paid out yet. */
  async function paintedRoom() {
    await quietP();
    const m0 = bal(me.party!), p0 = bal(paint.node.party!);
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Paint a 15 m² room', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await deposited(paint.node.party!, id, 'contractor');
    const p1 = bal(paint.node.party!);
    await doStage(paint, id, 0); await acceptStage(me, id, 0);
    await doStage(paint, id, 1); await acceptStage(me, id, 1);
    await balanceIs(paint.node.party!, p1 + 18_000_00);                       // the stages are paid, 10% is retained for the warranty
    return { q, id, m0, p0 };
  }

  test('an estimate with a warranty: 10% retained from the last stage, the total for the client is the same', async () => {
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Paint a 15 m² room', arbiters: w.arbiters });
    expect(q.price.total.amount).toBe(20_000_00);
    expect(q.price.retention?.amount).toBe(2_000_00);
    expect(q.price.stages.map(s => s.amount)).toEqual([6_000_00, 12_000_00]);
    expect(q.terms.warranty).toEqual({ ms: 2 * timing.day_ms, fix_ms: timing.day_ms });
  });

  test('the warranty passed without claims — the retention goes to the contractor exactly at the deadline', async () => {
    const { q, id, m0, p0 } = await paintedRoom();
    const c = closed(me.party!, id);
    await c;
    await balanceIs(paint.node.party!, p0 + 20_000_00);
    await balanceIs(me.party!, m0 - 20_000_00);
    void q;
  });

  test('a warranty claim: the contractor repaired it, the client accepted — the retention goes to the contractor', async () => {
    const { id, m0, p0 } = await paintedRoom();
    await claimDefect(me, id, 'the paint peeled off by the window');
    const c = closed(me.party!, id);
    expect((await paint.fixDefect(id, 'repainted the window reveal')).ok).toBe(true);
    await acceptFix(me, id);
    await c;
    await balanceIs(paint.node.party!, p0 + 20_000_00);
    await balanceIs(me.party!, m0 - 20_000_00);
  });

  test('a claim, and the contractor did not repair it by the deadline — the retention goes to the client', async () => {
    const { id, m0, p0 } = await paintedRoom();
    const c = closed(me.party!, id);
    await claimDefect(me, id, 'stains on the wall');
    await c;                                                                  // a one-shot trigger: the repair deadline
    await balanceIs(paint.node.party!, p0 + 18_000_00);
    await balanceIs(me.party!, m0 - 18_000_00);
  });

  test('a change order to work in progress: the same arbiters, its own payment; not possible for a closed job', async () => {
    await quietP();
    const q = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Paint a 15 m² room', arbiters: w.arbiters });
    const id = await orderWorks(me, q, { chain: w.chain });
    await deposited(paint.node.party!, id, 'contractor');
    const extra = await quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Also the ceiling', arbiters: w.arbiters, change_of: id });
    expect(extra.arbiter.candidates.map(c => c.did)).toEqual(q.arbiter.candidates.map(c => c.did));
    expect(extra.terms.change_of).toBe(id);
    const xid = await orderWorks(me, extra, { chain: w.chain });
    expect(me.arbiterSeat(xid)!.candidates.map(c => c.did)).toEqual(q.arbiter.candidates.map(c => c.did));
    await deposited(paint.node.party!, xid, 'contractor');
    const c = closed(me.party!, id);
    await stopWorks(me, id, 'the main job is cancelled');
    await c;
    await expect(quoteWorks(me, await find(painters, paint), { trade: 'painting', job: 'Also the walls', arbiters: w.arbiters, change_of: id })).rejects.toThrow(/closed/);
    expect(me.party!.deal(xid)!.closed).toBe(false);                         // the change order lives on as its own deal
    await stopWorks(me, xid, 'the ceiling too');
  });
});

describe('on-site handover (ADR 0076)', () => {
  const plumbers: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'plumbing' }], near: { ...phuket, radius_m: 20_000 } };
  test('the plumber delivers the stage only at a meeting with the client under the act hash: no delivery without a meeting, no acceptance by silence', async () => {
    await quiet();
    const q = await quoteWorks(me, await find(plumbers, somsak), { trade: 'plumbing', job: 'The kitchen tap leaks — replace it', arbiters: w.arbiters });
    expect(q.terms.stages[0]!.on_site).toBe(true);
    // the plan of an on-site stage has no "silence after delivery" path: only a meeting or the arbiter
    expect(JSON.stringify(worksPlan(q.terms.stages).payouts[0]!.release)).not.toContain('after');
    const id = await orderBathroomLike(q);
    const m0 = bal(me.party!), s0 = bal(somsak.node.party!);
    await expect(acceptOnSite(me, id, 0, proximityPair()[1])).rejects.toThrow('act');
    somsak.stageAct(id, 0, { summary: 'The tap is replaced, no leaks', photos: photos('tap') });
    expect(() => somsak.report(id, 0)).toThrow('on site');
    const c = closed(me.party!, id);
    const [door, phone] = proximityPair();
    const [r, token] = await Promise.all([somsak.handOver(id, 0, door), acceptOnSite(me, id, 0, phone)]);
    expect(token).not.toBeNull();
    expect(r.ok).toBe(true);
    await c;
    await balanceIs(somsak.node.party!, s0 + 2_500_00 + q.arbiter.fee.amount);     // the guarantee for the arbiter came back
    await balanceIs(me.party!, m0);
  });
});
async function orderBathroomLike(q: Awaited<ReturnType<typeof quoteWorks>>) {
  const id = await orderWorks(me, q, { chain: w.chain });
  await deposited(somsak.node.party!, id, 'contractor');
  await somsak.node.party!.idle();
  await me.party!.idle();
  return id;
}

describe('works: preliminary agreement and earnest money (ADR 0079)', () => {
  async function book() {
    await Promise.all([me.party!.idle(), build.node.party!.idle()]);
    const q = await quoteWorks(me, await find(tilers, build), { trade: 'tiling', job: 'Turnkey kitchen 9 m², start in a month', arbiters: w.arbiters, preliminary: true });
    expect(q.terms.earnest!.amount).toBe(Math.floor(q.price.stages[0]!.amount * 2_000 / 10_000));
    const counter = when(me.party!, e => e.kind === 'deposit' && e.change.role === 'contractor');
    const id = await orderWorks(me, q, { chain: w.chain });
    await counter;
    await Promise.all([me.party!.idle(), build.node.party!.idle()]);
    return { q, id, E: q.terms.earnest!.amount };
  }

  test('the crew is booked with earnest money; the balance is paid by the deadline — the work goes stage by stage, the earnest money counts towards the first stage', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { q, id, E } = await book();
    expect(build.funded(id)).toBe(false);                 // only the earnest money so far — the work does not start
    await balanceIs(me.party!, m0 - E);
    await payWorksRest(me, id);
    await build.whenFunded(id);
    const done = closed(me.party!, id);
    for (const k of [0, 1]) { await doStage(build, id, k); await acceptStage(me, id, k); }
    await done;
    await balanceIs(me.party!, m0 - q.price.total.amount);
    await balanceIs(build.node.party!, c0 + q.price.total.amount);
  });

  test('the crew took a bigger job and withdrew before the balance was paid — the client gets the earnest money doubled', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { id, E } = await book();
    const done = closed(me.party!, id);
    expect((await build.withdraw(id, 'took a bigger job for these dates')).ok).toBe(true);
    await done;
    await balanceIs(me.party!, m0 + E);
    await balanceIs(build.node.party!, c0 - E);
  });

  test('the client pressed "stop" instead of withdrawing and did not pay the balance — the earnest money still goes to the crew', async () => {
    const m0 = bal(me.party!), c0 = bal(build.node.party!);
    const { id, E } = await book();
    await stopWorks(me, id, 'changed our mind about the kitchen');
    await closed(me.party!, id);
    await balanceIs(me.party!, m0 - E);
    await balanceIs(build.node.party!, c0 + E);
  });
});

describe('reverse auction: a client\'s tender (ADR 0084)', () => {
  test('contractors bid sealed prices; the lowest wins; only the winner gives an estimate, at its own bid; the bid deposits come back', async () => {
    const client = await w.addClient('tender-client', 5_000_000);
    const arbiters = w.arbiters.trusted.map(a => a.did);
    // the person has no node of their own: the agent takes the bids itself (its message server)
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: createMessageServer(client.keys, client.handlers(tenderBehavior(client, { chains: [w.chain.did], arbiters }))) });
    const url = `http://127.0.0.1:${srv.port}`;
    try {
      const job = 'Kitchen 10 m²: remove the old tiles, new tiles';
      await Promise.all([somsak, build].map(c => c.node.party!.idle()));
      const pre = [somsak, build].map(c => bal(c.node.party!));
      for (const c of [somsak, build]) await w.mint(c.node.payTo(), 200_000);
      await Promise.all([somsak, build].map((c, i) => c.node.party!.wallet.waitUntil(() => bal(c.node.party!) === pre[i]! + 200_000)));
      // bids come after the opening, so all participants are ready by now
      const lot = openTender(client, { chains: [w.chain.did], arbiters, trade: 'tiling', job, currency: CUR, max_price: 3_000_000, deposit: 50_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
      await Promise.all([client.party!, somsak.node.party!, build.node.party!].map(p => p.idle()));
      const [c0, s1, b1] = [bal(client.party!), bal(somsak.node.party!), bal(build.node.party!)];
      const ref = { organizer: client.did, url, lot, chain: w.chain, arbiters: w.arbiters };
      await expect(build.bidTender({ ...ref, amount: 3_500_000 })).rejects.toThrow('from 1 to 3000000');
      const outcome = (c: Contractor) => new Promise<BidOutcome>(r => c.bidder.onOutcome(r));
      const [so, bo] = [outcome(somsak), outcome(build)];
      await somsak.bidTender({ ...ref, amount: 2_300_000 });
      await build.bidTender({ ...ref, amount: 2_100_000 });
      const [sOut, bOut] = await Promise.all([so, bo]);
      expect(sOut).toMatchObject({ ok: true, won: false });
      expect(bOut).toMatchObject({ ok: true, won: true, price: 2_100_000 });
      expect(tenderWinner(client, lot)).toEqual({ contractor: build.did, price: 2_100_000 });
      const tender = { lot, price: 2_100_000 };
      await expect(quoteWorks(client, await find(tilers, somsak), { trade: 'tiling', job, arbiters: w.arbiters, tender })).rejects.toThrow('did not win');
      const q = await quoteWorks(client, await find(tilers, build), { trade: 'tiling', job, arbiters: w.arbiters, tender });
      expect(q.price.total.amount).toBe(2_100_000);
      expect(q.price.stages.map(s => s.amount)).toEqual([700_000, 1_400_000]);   // the estimate of 20,000 + 40,000 is scaled to the bid
      await orderWorks(client, q, { chain: w.chain });
      await settleTender(client, lot);
      await balanceIs(client.party!, c0 - 2_100_000);
      await balanceIs(somsak.node.party!, s1);
      await balanceIs(build.node.party!, b1 - q.arbiter.fee.amount);              // the bid deposit came back; the contract holds the guarantee of the arbiter's fee
    } finally { srv.stop(true); for (const c of [somsak, build]) c.bidder.stop(); }
  });
});

describe('contractor restart', () => {
  test('the order was paid while the contractor was disconnected from the network: after connecting — the work is paid, there is one guarantee for the arbiter', async () => {
    await quiet();
    const q = await quoteWorks(me, await find(tilers, somsak), { trade: 'tiling', job: 'Bathroom: remove the tiles, pipes, new tiles', arbiters: w.arbiters });
    somsak.node.stopWatching();
    const id = await orderWorks(me, q, { chain: w.chain });
    await me.party!.idle();
    expect(somsak.funded(id)).toBe(false);
    const own = (p: Party) => (p.deal(id)?.lines ?? []).filter(l => l?.funder === 'contractor');
    const party = await somsak.node.connectChain(w.chain);
    await new Promise<void>(r => { const check = () => { if (somsak.funded(id) && own(party).length) r(); }; party.on(check); check(); });
    // one more connection — the snapshot comes again, but nothing is repeated
    somsak.node.stopWatching();
    const again = await somsak.node.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect(own(again)).toHaveLength(1);
    expect(somsak.funded(id)).toBe(true);
  });
});

describe('long job: more than four stages (ADR 0094)', () => {
  test('the whole amount is locked at once; after three stages the continuation line moves to the continuation deal, bypassing the client', async () => {
    const coders: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'code' }, { path: 'remote', op: 'eq', value: true }] };
    const l0 = bal(lab.node.party!);
    const mine = (deal: string) => (me.party!.deal(deal)?.lines ?? []).filter(l => l?.funder === 'client' && l.opening);
    const q = await quoteWorks(me, await find(coders, lab), { trade: 'code', job: 'Online shop: catalog, cart, payment', arbiters: w.arbiters });
    expect(q.terms.stages).toHaveLength(3);
    expect(q.terms.next).toHaveLength(2);
    expect(q.price.next?.map(m => m.amount)).toEqual([4_000_00, 5_000_00]);
    const id = await orderWorks(me, q, { chain: w.chain });
    await lab.whenFunded(id);
    // the network holds the whole amount from the start: three stages and the continuation line
    expect(mine(id).map(l => l.opening!.cap)).toEqual([1_000_00, 2_000_00, 3_000_00, 9_000_00]);
    for (const k of [0, 1, 2]) { await doStage(lab, id, k); await acceptStage(me, id, k); }
    const next = await continueWorks(me, id, { arbiters: w.arbiters, chain: w.chain });
    await lab.whenFunded(next);
    // the continuation is paid by moving the continuation line: the client locked nothing anew
    expect(mine(id)[3]!.state).toBe('claimed');
    expect(mine(next).map(l => l.opening!.cap)).toEqual([4_000_00, 5_000_00]);
    for (const k of [0, 1]) { await doStage(lab, next, k); await acceptStage(me, next, k); }
    await Promise.all([closed(lab.node.party!, id), closed(lab.node.party!, next)]);
    await balanceIs(lab.node.party!, l0 + 15_000_00);
  }, 300_000);

  test('with earnest money and a warranty: the earnest money is in the first deal, the retention travels to the continuation with the line and is paid out after the warranty period', async () => {
    const coders: QueryTemplate = { schema: 'works', type: 'works.service', filters: [{ path: 'trade', op: 'eq', value: 'code' }, { path: 'remote', op: 'eq', value: true }] };
    const l0 = bal(labPro.node.party!);
    const q = await quoteWorks(me, await find(coders, labPro), { trade: 'code', job: 'Online shop with a warranty', arbiters: w.arbiters, preliminary: true });
    expect([q.terms.stages.length, q.terms.next?.length]).toEqual([3, 2]);
    expect(q.price.retention?.amount).toBe(1_500_00);
    expect(q.terms.earnest?.amount).toBe(200_00);
    const counter = when(me.party!, e => e.kind === 'deposit' && e.change.role === 'contractor');
    const id = await orderWorks(me, q, { chain: w.chain });
    await counter;
    await payRest(me, id);
    await labPro.whenFunded(id);
    const mine = (deal: string) => (me.party!.deal(deal)?.lines ?? []).filter(l => l?.funder === 'client' && l.opening).map(l => l.opening!.cap);
    // earnest money, the balance of the first stage, two stages and the continuation line: stages 4 and 5 with the retention (4,000 + 5,000 − 1,500 + 1,500)
    expect(mine(id).sort((a, b) => a - b)).toEqual([200_00, 800_00, 2_000_00, 3_000_00, 9_000_00]);
    for (const k of [0, 1, 2]) { await doStage(labPro, id, k); await acceptStage(me, id, k); }
    const next = await continueWorks(me, id, { arbiters: w.arbiters, chain: w.chain });
    await labPro.whenFunded(next);
    // the continuation holds the stages and the warranty retention
    expect(mine(next)).toEqual([4_000_00, 3_500_00, 1_500_00]);
    for (const k of [0, 1]) { await doStage(labPro, next, k); await acceptStage(me, next, k); }
    // no claims — after the warranty period the retention goes to the contractor, the deals are closed
    await Promise.all([closed(labPro.node.party!, id), closed(labPro.node.party!, next)]);
    await balanceIs(labPro.node.party!, l0 + 15_000_00);
  }, 300_000);
});