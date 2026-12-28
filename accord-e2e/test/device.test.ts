// Device agents (spec 01 §Device agents, ADR 0110): a refrigerator buys the everyday things itself while its owner's agent is offline;
// its question about an expensive one waits until the owner connects. A car orders its own repair and hands itself over.
// (The demo shop sells hardware: bulbs stand for the everyday item, paint for the expensive one.)
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { proximityPair, type DevicePolicy, type HashId, type Json } from '../../accord-core/src/index.ts';
import { Gateway, startGateway, ownerRequest, HitBook, coreTools } from '../../accord-gateway/src/index.ts';
import { Device, type DeviceService } from '../../accord-agent/src/index.ts';
import { goodsForDevice } from '../../accord-agent/examples/commerce/device.ts';
import { repairForDevice } from '../../accord-agent/examples/repair/device.ts';
import { Workshop } from '../../accord-node/examples/repair/workshop-service.ts';
import { parkingForDevice } from '../../accord-agent/examples/parking/device.ts';
import { Parking } from '../../accord-node/examples/parking/parking-service.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const DAY = 86_400_000, policy = { confirm_ms: 3000, handover_ms: DAY };
const m = (amount: number) => ({ amount, currency: CUR });
const until = new Date(Date.now() + 30 * DAY).toISOString();
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>, shop: Workshop, lot: Parking, fridge: Device, car: Device, seq = 0;

const next = async (pred: (e: { kind: string; data: any }) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (pred(e)) return e as { kind: string; data: any }; } };
const asked = (text: string) => next(e => e.kind === 'confirmation.requested' && String(e.data.title).includes(text));
const run = (name: string, a: Record<string, unknown>) => coreTools(gw, new HitBook()).find(t => t.name === name)!.run(a) as Promise<Record<string, any>>;
const approve = async (id: string) => { await gw.decide(id, true); const e = await next(x => (x.kind === 'action.done' || x.kind === 'action.failed') && x.data.id === id); if (e.kind !== 'action.done') throw new Error(e.data.error); };
const cat = (value: string) => ({ filters: [{ path: 'category', op: 'eq', value }], quantity: 1 }) as unknown as Record<string, Json>;
const bulb = cat('lighting.bulbs'), paint = cat('paint.interior');
const device = async (name: string, services: DeviceService[]) => {
  const d = await Device.init(join(w.dir, name), services);
  for (const x of w.indexers) await d.agent.addIndexer(x.ix.did, x.url);
  d.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await d.start({ chain: w.chain, port: 0 });
  return d;
};

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/device/', import.meta.url).pathname, policy });
  const o = await w.org('workshop', { legal_name: 'Phuket Auto Repair' }, n => {
    shop = new Workshop(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, currency: CUR, inspection: 10_000, max_value: 1_000_000, limit: () => 150_000, timing: { handover_ms: DAY, return_ms: DAY, pickup_ms: DAY, claim_ms: 3000 }, trust: w.trustView });
    return { behavior: shop.behavior(), extra: shop.handlers() };
  });
  const pk = await w.org('parking', { legal_name: 'Patong Parking Co' }, n => {
    lot = new Parking(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, lot: 'P2', places: 1, trust: w.trustView, timing: { hold_ms: 60_000, max_ms: 120_000, claim_ms: 5_000 },
      tariff: { currency: CUR, free_ms: 0, step_ms: 60_000, per_step: 2_000, day_ms: DAY, day_max: 100_000 } });
    return { behavior: lot.behavior(), extra: lot.handlers() };
  });
  // the owner has a passport: a power of attorney is signed with it
  gw = await Gateway.init(join(w.dir, 'gw'), { zone: order.zone, address: order.address });
  await gw.agent.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Anna', birth_date: '1985-03-08' });
  const passport = gw.agent.awaitCredential(); await w.approveLast(); await passport;
  srv = await startGateway(gw, { port: 0, chain: w.chain });
  await Promise.all([w.mint(gw.agent.payTo(), 2_000_000), w.mint(shop.node.payTo(), 2_000_000), w.mint(lot.node.payTo(), 500_000)]);
  await Promise.all([gw.agent.party!.wallet.waitBalance(CUR, 2_000_000), shop.node.party!.wallet.waitBalance(CUR, 2_000_000)]);
  fridge = await device('fridge', [goodsForDevice({ chain: w.chain, arbiters: w.buyerArbiters, policy })]);
  car = await device('car', [repairForDevice({ chain: w.chain, arbiters: w.buyerArbiters, workshops: [{ did: shop.did, url: o.url }] }),
    parkingForDevice({ chain: w.chain, arbiters: w.buyerArbiters, lots: [{ did: lot.did, url: pk.url, lot: 'P2' }] })]);
}, 180_000);
afterAll(() => { fridge?.stop(); car?.stop(); srv?.stop(true); w?.stop(); });

describe('refrigerator', () => {
  const rules: DevicePolicy = { until, otherwise: 'refuse', rules: [
    { name: 'everyday', service: 'commerce', filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }], mode: 'auto', max: m(100_000), limits: [{ per_ms: 7 * DAY, count: 1 }] },
    { name: 'expensive', service: 'commerce', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }], mode: 'ask' }] };

  test('orders nothing without permission; a stranger without the code cannot take it; the owner gives rules and an allowance', async () => {
    expect(() => fridge.need({ id: 'early', service: 'commerce', want: bulb })).toThrow('has not given');
    const { code: _c, ...noCode } = fridge.pairing();
    await expect(gw.devices.grant(noCode, 'Refrigerator', rules, m(100_000))).rejects.toThrow('wrong code');
    const c = await run('accord_device_grant', { link: fridge.pairing(), name: 'Refrigerator', policy: rules, allowance: m(100_000) });
    expect(gw.devices.list()).toHaveLength(0);                          // the AI only proposed it
    await approve(c.confirmation);
    expect(fridge.allowanceLeft()).toBe(100_000);
    expect(await (await ownerRequest(srv.url, gw.ownerToken)).text()).toContain('everyday (commerce): without asking');
  });

  test('the owner is offline: the refrigerator buys the everyday item itself and meets the courier; its question waits', async () => {
    srv.stop(true); gw.agent.close();
    fridge.need({ id: 'n1', service: 'commerce', want: bulb, reason: 'the last one is gone' });
    const done = await fridge.until('n1');
    expect(done).toMatchObject({ state: 'done' });
    expect(fridge.need({ id: 'n1', service: 'commerce', want: bulb }).agreement).toBe(done.agreement!);   // a repeat does not buy again
    const id = done.agreement as HashId, a = fridge.agent.deals.agreement(id)!;
    expect(a.offer.roles.buyer).toBe(fridge.agent.did);
    expect(a.offer.principals!.buyer!.principal).toBe(gw.agent.did);
    await w.shop.node.fact(id, 'handed_over');
    const [courier, near] = proximityPair();
    const [cosign] = await Promise.all([w.carrier.node.meet(id, courier, { with: 'buyer' }), fridge.answerMeeting(near)]);
    expect((await w.carrier.node.fact(id, 'delivered', { cosign: cosign as unknown as Json })).ok).toBe(true);

    fridge.need({ id: 'n2', service: 'commerce', want: paint });
    expect(await fridge.until('n2', ['asked', 'failed'])).toMatchObject({ state: 'asked' });
    fridge.need({ id: 'n3', service: 'commerce', want: cat('garden.hoses') });
    expect(await fridge.until('n3')).toMatchObject({ state: 'refused' });
  });

  test('the owner comes online: the question is there at once; "yes" gives the money for exactly this order', async () => {
    gw = await Gateway.open(join(w.dir, 'gw')); seq = 0;
    srv = await startGateway(gw, { port: 0, chain: w.chain });
    const q = await asked('Refrigerator');
    expect(gw.devices.list()[0]!.orders.find(x => x.id === 'n1')).toMatchObject({ state: 'done' });   // and what it bought meanwhile
    const left = fridge.allowanceLeft();
    await approve(q.data.id);
    expect(await fridge.until('n2')).toMatchObject({ state: 'done' });
    expect(fridge.allowanceLeft()).toBe(left);                          // the everyday allowance is untouched
    // a second everyday item this week is over the limit — a question; the owner says no
    fridge.need({ id: 'n4', service: 'commerce', want: bulb });
    const q4 = await asked('Refrigerator');
    expect(q4.data.details.why_asked).toContain('limit of rule "everyday" is used up');
    await gw.decide(q4.data.id, false);
    expect(await fridge.until('n4')).toMatchObject({ state: 'refused', reason: 'the owner declined' });
  });

  test('something is wrong with an order: the owner reports it, the device stops the payout and disputes with the fee the owner put up', async () => {
    const id = fridge.needs().find(n => n.id === 'n2')!.agreement as HashId, me = fridge.agent.party!;
    await w.shop.node.fact(id, 'handed_over');
        const opened = new Promise<void>(r => { for (const { a } of w.arbiters) { const off = a.onCase(c => { if (c.agreement === id && c.opened_by) { off(); r(); } }); } });
    const c = await run('accord_device_problem', { did: fridge.agent.did, order: 'n2', reason: 'the parcel never came' });
    expect(me.deal(id)!.facts.some(f => f.event === 'disputed')).toBe(false);     // the AI only proposed it
    await approve(c.confirmation);
    await opened;
    const drawn = await fridge.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    expect(gw.confirmations().filter(x => x.status === 'pending')).toHaveLength(0);   // decided once, not asked again
    const wallet = gw.agent.party!.wallet, had = wallet.balance(CUR);
    await arb.rule(id, { amounts: { seller: 0, carrier: 0 }, forfeit: ['carrier'], reason: 'lost in transit' });
    const over = await next(e => e.kind === 'device.notice');
    expect(over.data.title).toContain('disputed order is closed');
    await wallet.waitUntil(() => wallet.balance(CUR) > had);                        // the price and the fee are back with the owner
  });

  test('the permission is taken back on the network: the rest of the money returns, the refrigerator orders nothing', async () => {
    const left = fridge.allowanceLeft(), wallet = gw.agent.party!.wallet, had = wallet.balance(CUR);
    expect(left).toBeGreaterThan(0);
    await gw.devices.revoke(fridge.agent.did);
    await wallet.waitUntil(() => wallet.balance(CUR) >= had + left);
    expect(() => fridge.need({ id: 'n5', service: 'commerce', want: bulb })).toThrow('has not given');
  });
});

test('car: orders its repair for the owner, hands itself over; new damage on return is shown to the owner', async () => {
  await gw.devices.grant(car.pairing(), 'Car', { until, otherwise: 'ask', limits: [{ per_ms: 30 * DAY, amount: m(200_000) }], rules: [
    { name: 'parking', service: 'parking', mode: 'auto', max: m(10_000) }, { name: 'brakes', service: 'repair', filters: [{ path: 'work', op: 'in', values: ['brake pads', 'brake fluid'] }], mode: 'auto', max: m(150_000) }] }, m(200_000));
  car.need({ id: 'r1', service: 'repair', want: { item: 'car', work: 'brake pads', value: 800_000 }, reason: 'pads worn to 2 mm' });
  const done = await car.until('r1');
  expect(done).toMatchObject({ state: 'done' });
  const id = done.agreement as HashId, me = car.agent.party!;
  const seen = (ok: () => boolean, p = me) => new Promise<void>(r => { if (ok()) return r(); const off = p.on(() => { if (ok()) { off(); r(); } }); });
  await seen(() => (me.deal(id)?.lines ?? []).some(l => l?.payout === 1 && l.funder === 'workshop'));   // the workshop's deposit for the car

  shop.handoverAct(id, { photos: ['sha256:' + 'a'.repeat(64)], defects: ['scratch on the door'] });
  const a = proximityPair();
  expect((await Promise.all([shop.takeIn(id, a[0]), car.answerMeeting(a[1])]))[0].ok).toBe(true);
  // the estimate is within the allowed limit: agreed to without the owner
  expect((await shop.estimate(id, { work: 'front brake pads', price: 90_000, ready_by: '2027-01-05' })).ok).toBe(true);
  await seen(() => shop.decided(id) === true, shop.node.party!);
  expect(gw.confirmations().filter(c => c.status === 'pending')).toHaveLength(0);
  expect((await shop.ready(id)).ok).toBe(true);

  shop.returnAct(id, { photos: ['sha256:' + 'b'.repeat(64)], defects: ['scratch on the door', 'dent in the bumper'], done: 'pads replaced' });
  const b = proximityPair(), back = Promise.all([shop.giveBack(id, b[0]), car.answerMeeting(b[1])]);
  const q = await asked('Car: new damage');
  expect(q.data.details.order.new_damage).toEqual(['dent in the bumper']);
  await gw.decide(q.data.id, true);
  expect((await back)[0].ok).toBe(true);
});

test('car: parks by itself — the mark at the gate and the bill by the tariff are checked, the rest of the cap is the owner\'s again', async () => {
  car.need({ id: 'p1', service: 'parking', want: { stay_ms: 30_000 } });
  const done = await car.until('p1');
  expect(done).toMatchObject({ state: 'done', amount: m(4_000) });
  const id = done.agreement as HashId, them = lot.node.party!;
  await new Promise<void>(r => { const ok = () => lot.stay(id)?.paid === true; if (ok()) return r(); const off = them.on(() => { if (ok()) { off(); r(); } }); });
  const wallet = gw.agent.party!.wallet, had = wallet.balance(CUR);
  for (const kind of ['entry', 'exit'] as const) {
    const [gate, near] = proximityPair();
    expect((await Promise.all([lot.gate(id, kind, gate), car.answerMeeting(near)]))[0].ok).toBe(true);
    const inside = () => car.agent.party!.deal(id)!.facts.some(f => f.event === 'entered');
    await new Promise<void>(r => { if (inside()) return r(); const off = car.agent.party!.on(() => { if (inside()) { off(); r(); } }); });
  }
  await wallet.waitUntil(() => wallet.balance(CUR) >= had + 2_000);
}, 45_000);
