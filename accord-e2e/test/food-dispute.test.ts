// A dispute about food (ADR 0158, profile food/v0): the wrong dish or a lost bag. The bags that are fine are paid for at once, the arbiter decides about the rest;
// without a dispute everybody is paid when the time for objections is over.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import type { Kitchen } from '../../accord-node/examples/food/kitchen-service.ts';
import type { Courier } from '../../accord-node/examples/food/courier-service.ts';
import { quoteKitchen, quoteCourier, orderFood, isCommitted, bags, signBag, acceptFood, disputeFood } from '../../accord-agent/examples/food/order.ts';
import { startFoodWorld, CUR, type FoodWorld } from '../src/food-world.ts';

const timing = { accept_ms: 20_000, ready_ms: 40_000, deliver_ms: 50_000 }, here = { lat_e6: 7_820_000, lon_e6: 98_300_000 };
const soup = [{ code: 'tom-yum', qty: 1 }], cake = [{ code: 'cake', qty: 2 }];
let w: FoodWorld, me: Agent, a: Kitchen, b: Kitchen, c: Courier;
const bal = (p: Party) => p.wallet.balance(CUR), all = () => [me.party!, a.node.party!, b.node.party!, c.node.party!];
const balances = async () => { await Promise.all(all().map(p => p.idle())); return all().map(bal); };
const settle = async (was: number[], change: number[]) => { await Promise.all(all().map((p, i) => Promise.race([p.wallet.waitUntil(() => bal(p) === was[i]! + change[i]!), new Promise(r => setTimeout(r, 60_000))]))); expect(all().map((p, i) => bal(p) - was[i]!)).toEqual(change); };
const on = (p: Party, ok: () => boolean) => new Promise<void>(r => { const off = p.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
const hit = (k: Kitchen | Courier) => ({ author: k.did, url: k.node.config().public_url as string });
async function order() {
  const ks = [await quoteKitchen(me, hit(a), soup), await quoteKitchen(me, hit(b), cake)], q = await quoteCourier(me, hit(c), 2);
  const id = await orderFood(me, ks, q, { chain: w.chain, timing, drop: here, arbiters: w.arbiters });
  await on(me.party!, () => isCommitted(me, id));
  await Promise.all([on(a.node.party!, () => a.cooking(id)), on(b.node.party!, () => b.cooking(id))]);
  a.ready(id); b.ready(id);
  for (const k of [0, 1]) expect((await c.pickUp(id, k)).ok).toBe(true);
  return id;
}
async function handOver(id: HashId, k: number) {
  const bag = (await bags(me, id))[k]!, [door, phone] = proximityPair();
  const [r] = await Promise.all([c.deliver(id, k, door), signBag(me, id, k, bag, k ? cake : soup, phone)]);
  expect(r.ok).toBe(true);
}
beforeAll(async () => {
  w = await startFoodWorld({ dir: new URL('../.test-data/food-dispute/', import.meta.url).pathname, arbiter: true, claim_ms: 25_000 });
  a = await w.addKitchen('Soups', { cuisine: 'thai', license: true, location: here, cook_ms: 3_000, menu: [{ code: 'tom-yum', title: 'Tom Yum', cuisine: 'thai', price: { amount: 150_00, currency: CUR }, veg: false }] });
  b = await w.addKitchen('Cakes', { cuisine: 'desserts', license: true, location: here, cook_ms: 3_000, menu: [{ code: 'cake', title: 'Cake', cuisine: 'desserts', price: { amount: 100_00, currency: CUR }, veg: true }] });
  c = await w.addCourier('Mali', { location: here, base: { amount: 40_00, currency: CUR }, per_pickup: { amount: 10_00, currency: CUR }, ride_ms: 5_000 });
  me = await w.addBuyer('buyer', 10_000_00);
}, 240_000);
afterAll(() => w?.stop());

test('one bag is wrong: the other kitchen and the courier are paid at once, the arbiter decides about this one, the kitchen pays the fee', async () => {
  const was = await balances(), id = await order();
  await handOver(id, 0); await handOver(id, 1);
  expect(me.party!.deal(id)!.closed).toBe(false);                      // there is time for objections
  await expect(disputeFood(me, id, { bags: [], reason: 'x' })).rejects.toThrow('which bags');
  expect((await disputeFood(me, id, { bags: [1], reason: 'one cake of two, and it is crushed' })).status).toBe('open');
  await on(a.node.party!, () => bal(a.node.party!) === was[1]! + 150_00 - 10_00);   // paid; the deposit is still in
  expect((await w.arbiter!.rule(id, { amounts: { kitchen_2: 50_00 }, forfeit: ['kitchen_2'], reason: 'half of the order' })).ok).toBe(true);
  await settle(was, [-150_00 - 50_00 - 60_00, 150_00, 50_00 - 10_00, 60_00]);
});

test('all is well: the buyer says so and everybody is paid at once; says nothing — after the time for objections', async () => {
  const was = await balances(), id = await order();
  await handOver(id, 0); await handOver(id, 1);
  await acceptFood(me, id);
  await settle(was, [-410_00, 150_00, 200_00, 60_00]);
  const quiet = await order();
  await handOver(quiet, 0); await handOver(quiet, 1);
  await settle(was, [-820_00, 300_00, 400_00, 120_00]);
});

test('a bag was not brought: the courier gets nothing and pays the fee, the kitchen that gave it the bag is paid', async () => {
  const was = await balances(), id = await order();
  await handOver(id, 0);
  await disputeFood(me, id, { bags: [1], courier: true, reason: 'only the soup was brought' });
  expect((await w.arbiter!.rule(id, { amounts: { kitchen_2: 200_00, courier: 0 }, forfeit: ['courier'], reason: 'the kitchen gave the bag to the courier' })).ok).toBe(true);
  await settle(was, [-350_00, 150_00, 200_00, -10_00]);
});
