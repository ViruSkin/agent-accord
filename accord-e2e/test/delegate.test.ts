// Devices that order by themselves (spec 01 §Delegates, ADR 0110): a refrigerator buys the everyday things without asking,
// asks about the expensive ones and meets the courier; a car orders its own repair and hands itself over. (The demo shop
// sells hardware: bulbs stand for the everyday item, paint for the expensive one.)
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Delegate, generateKeyPair, proximityPair, type DelegatePolicy, type HashId, type Json } from '../../accord-core/src/index.ts';
import { Gateway, startGateway, HitBook, coreTools } from '../../accord-gateway/src/index.ts';
import { goodsForDelegates } from '../../accord-gateway/examples/commerce/delegate.ts';
import { repairForDelegates } from '../../accord-gateway/examples/repair/delegate.ts';
import { Workshop } from '../../accord-node/examples/repair/workshop-service.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const DAY = 86_400_000, policy = { confirm_ms: 3000, handover_ms: DAY };
const m = (amount: number) => ({ amount, currency: CUR });
const until = new Date(Date.now() + 30 * DAY).toISOString();
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>, shop: Workshop;
const fridgeKeys = generateKeyPair(), carKeys = generateKeyPair();
let fridge: Delegate, car: Delegate, seq = 0;

const next = async (pred: (e: { kind: string; data: any }) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (pred(e)) return e as { kind: string; data: any }; } };
const asked = (text: string) => next(e => e.kind === 'confirmation.requested' && String(e.data.title).includes(text));
const pending = () => gw.confirmations().filter(c => c.status === 'pending');
const run = (name: string, a: Record<string, unknown>) => coreTools(gw, new HitBook()).find(t => t.name === name)!.run(a) as Promise<Record<string, any>>;
const bulb = { filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }], quantity: 1 } as unknown as Record<string, Json>;
const paint = { filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }], quantity: 1 } as unknown as Record<string, Json>;

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/delegate/', import.meta.url).pathname, policy });
  const o = await w.org('workshop', { legal_name: 'Phuket Auto Repair' }, n => {
    shop = new Workshop(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, currency: CUR, inspection: 10_000, max_value: 1_000_000, limit: () => 150_000, timing: { handover_ms: DAY, return_ms: DAY, pickup_ms: DAY, claim_ms: 3000 } });
    return { behavior: shop.behavior(), extra: shop.handlers() };
  });
  gw = await Gateway.init(w.dir + 'gw', { zone: order.zone, address: order.address });
  for (const x of w.indexers) await gw.agent.addIndexer(x.ix.did, x.url);
  gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  srv = await startGateway(gw, { port: 0, chain: w.chain, delegateServices: [goodsForDelegates({ chain: w.chain, arbiters: w.buyerArbiters, policy }), repairForDelegates({ chain: w.chain, arbiters: w.buyerArbiters, workshops: [{ did: shop.did, url: o.url }] })] });
  await Promise.all([w.mint(gw.agent.payTo(), 3_000_000), w.mint(shop.node.payTo(), 2_000_000)]);
  await Promise.all([gw.agent.party!.wallet.waitBalance(CUR, 3_000_000), shop.node.party!.wallet.waitBalance(CUR, 2_000_000)]);
  fridge = new Delegate(fridgeKeys, { did: gw.agent.did, url: srv.url }); car = new Delegate(carKeys, { did: gw.agent.did, url: srv.url });
}, 180_000);
afterAll(() => { fridge?.close(); car?.close(); srv?.stop(true); w?.stop(); });

describe('refrigerator', () => {
  const rules: DelegatePolicy = { until, otherwise: 'refuse', limits: [{ per_ms: 30 * DAY, amount: m(500_000) }], rules: [
    { name: 'everyday', service: 'goods', filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }], mode: 'auto', max: m(100_000), limits: [{ per_ms: 7 * DAY, count: 1 }], meets: true },
    { name: 'expensive', service: 'goods', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }], mode: 'ask' }] };

  test('orders nothing until the person allows it; an automatic rule without a ceiling is not accepted', async () => {
    await expect(fridge.need({ id: 'early', service: 'goods', want: bulb })).rejects.toThrow('not a delegate');
    await expect(run('accord_delegate_grant', { did: fridgeKeys.did, name: 'Refrigerator', policy: { ...rules, limits: [], rules: [{ name: 'all', service: 'goods', mode: 'auto' }] } })).rejects.toThrow('needs a ceiling');
    const c = await run('accord_delegate_grant', { did: fridgeKeys.did, name: 'Refrigerator', policy: rules });
    expect(gw.delegates.list()).toHaveLength(0);                        // the AI only proposed it
    await gw.decide(c.confirmation, true);
    expect(await (await fetch(srv.confirmUrl)).text()).toContain('everyday (goods): without asking');
    await fridge.connect();
  });

  test('the everyday item: bought without the person, and the refrigerator itself meets the courier', async () => {
    const n = await fridge.need({ id: 'n1', service: 'goods', want: bulb, reason: 'the last one is gone' });
    expect(n.state).toBe('working');
    const done = await fridge.until('n1');
    expect(done).toMatchObject({ state: 'done' });
    expect(pending()).toHaveLength(0);
    expect((await fridge.need({ id: 'n1', service: 'goods', want: bulb })).agreement).toBe(done.agreement!);   // a repeat does not buy again
    const id = done.agreement as HashId;
    await w.shop.node.fact(id, 'handed_over');
    await fridge.task(id);
    const [courier, near] = proximityPair();
    const [cosign] = await Promise.all([w.carrier.node.meet(id, courier, { with: 'buyer' }), fridge.answerMeeting(near)]);
    expect((await w.carrier.node.fact(id, 'delivered', { cosign: cosign as unknown as Json })).ok).toBe(true);
    await next(e => e.kind === 'escrow.closed' && e.data.agreement === id);
  });

  test('over the limit and the expensive item — the person is asked; what no rule covers is refused', async () => {
    await fridge.need({ id: 'n2', service: 'goods', want: bulb });
    const q2 = await asked('Refrigerator asks');
    expect(q2.data.details.why_asked).toContain('limit of rule "everyday" is used up');
    await gw.decide(q2.data.id, false);
    expect(await fridge.until('n2')).toMatchObject({ state: 'refused', reason: 'the person declined' });

    await fridge.need({ id: 'n3', service: 'goods', want: paint });
    const q3 = await asked('Refrigerator asks');
    expect(await fridge.until('n3', ['asked'])).toMatchObject({ state: 'asked' });
    await gw.decide(q3.data.id, true);
    expect(await fridge.until('n3')).toMatchObject({ state: 'done' });

    await fridge.need({ id: 'n4', service: 'goods', want: { filters: [{ path: 'category', op: 'eq', value: 'garden.hoses' }], quantity: 1 } as never });
    expect(await fridge.until('n4')).toMatchObject({ state: 'refused' });
    await fridge.need({ id: 'n5', service: 'repair', want: { item: 'x', work: 'y', value: 1 } });
    expect(await fridge.until('n5')).toMatchObject({ state: 'refused', reason: 'not allowed' });
  });

  test('the permission is taken back — the next need is refused at once', async () => {
    gw.delegates.revoke(fridgeKeys.did);
    await expect(fridge.need({ id: 'n6', service: 'goods', want: bulb })).rejects.toThrow('not a delegate');
  });
});

test('car: orders its repair within the allowed price, hands itself over; new damage on return is shown to the person', async () => {
  gw.delegates.grant(carKeys.did, 'Car', { until, otherwise: 'ask', limits: [{ per_ms: 30 * DAY, amount: m(300_000) }], rules: [
    { name: 'brakes', service: 'repair', filters: [{ path: 'work', op: 'in', values: ['brake pads', 'brake fluid'] }], mode: 'auto', max: m(150_000), meets: true }] });
  await car.connect();
  await car.need({ id: 'r1', service: 'repair', want: { item: 'car', work: 'brake pads', value: 800_000 }, reason: 'pads worn to 2 mm' });
  const done = await car.until('r1');
  expect(done).toMatchObject({ state: 'done' });
  const id = done.agreement as HashId, me = gw.agent.party!;
  await car.task(id);
  const seen = (ok: () => boolean, p = me) => new Promise<void>(r => { if (ok()) return r(); const off = p.on(() => { if (ok()) { off(); r(); } }); });
  await seen(() => (me.deal(id)?.lines ?? []).some(l => l?.payout === 1 && l.funder === 'workshop' && !!l.opening));   // the workshop's deposit for the car

  shop.handoverAct(id, { photos: ['sha256:' + 'a'.repeat(64)], defects: ['scratch on the door'] });
  const a = proximityPair();
  expect((await Promise.all([shop.takeIn(id, a[0]), car.answerMeeting(a[1])]))[0].ok).toBe(true);
  // the estimate is within the allowed limit: agreed to without the person
  expect((await shop.estimate(id, { work: 'front brake pads', price: 90_000, ready_by: '2027-01-05' })).ok).toBe(true);
  await seen(() => shop.decided(id) === true, shop.node.party!);
  expect(pending()).toHaveLength(0);
  expect((await shop.ready(id)).ok).toBe(true);

  shop.returnAct(id, { photos: ['sha256:' + 'b'.repeat(64)], defects: ['scratch on the door', 'dent in the bumper'], done: 'pads replaced' });
  const b = proximityPair(), back = Promise.all([shop.giveBack(id, b[0]), car.answerMeeting(b[1])]);
  const q = await asked('Car: new damage');
  expect(q.data.details.new_damage).toEqual(['dent in the bumper']);
  await gw.decide(q.data.id, true);
  expect((await back)[0].ok).toBe(true);
});
