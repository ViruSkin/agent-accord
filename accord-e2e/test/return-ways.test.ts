// A return without going to the shop and an exchange (ADR 0159): the courier collects at the door and the shop pays for it; another variant at the same price is given at the counter
// under the shop's pledge, and later it can be returned like any other goods.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(110_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { proximityPair, type HashId, type Json, type ProximityLink } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { handOut, acceptReturnAtCounter, giveExchange, takeFromCourier, acceptReturned, disputeReturned } from '../../accord-node/examples/shop/shop-service.ts';
import { collectReturn, deliverReturn } from '../../accord-node/examples/carrier/carrier-service.ts';
import { askReturn, askCourierReturn, startReturn, handBack, takeExchange } from '../../accord-agent/examples/commerce/returns.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 60_000, handover_ms: 60_000 };
let w: World;
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/return-ways/', import.meta.url).pathname, policy });
  const lamp = structuredClone((w.shopData.listings as unknown as { product_code: string }[]).find(l => l.product_code === 'lamp-e27-9w')!) as unknown as { variants: { sku: string; stock: Json }[] };
  lamp.variants[1]!.stock = [{ location: 'store-1', quantity: 2 }];
  await w.shop.node.publish(w.indexers[0]!.ix.did, 'goods', 'commerce.listing', lamp as unknown as Json);
}, 110_000);
afterAll(() => w?.stop());
const me = () => w.agent.party!, shop = () => w.shop.node.party!, carrier = () => w.carrier.node.party!, all = () => [me(), shop(), carrier()];
const bal = (p: Party) => p.wallet.balance(CUR), shopAt = () => ({ did: w.shop.node.did, url: w.shop.url });
const on = (p: Party, ok: () => boolean) => new Promise<void>(r => { const off = p.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
const closed = (id: string) => Promise.all(all().slice(0, 2).map(p => on(p, () => !!p.deal(id)?.closed)));
const balances = async () => { await Promise.all(all().map(p => p.idle())); return all().map(bal); };
const settle = async (was: number[], change: number[]) => { await Promise.all(all().map((p, i) => Promise.race([p.wallet.waitUntil(() => bal(p) === was[i]! + change[i]!), new Promise(r => setTimeout(r, 40_000))]))); expect(all().map((p, i) => bal(p) - was[i]!)).toEqual(change); };
const near = async <A, B>(a: (l: ProximityLink) => Promise<A>, b: (l: ProximityLink) => Promise<B>) => { const [x, y] = proximityPair(); return Promise.all([a(x), b(y)]); };
const lockedForMe = (id: HashId) => on(me(), () => me().myLines(id).some(l => l.payout === 0 && !!l.opening));
const WARM = 'lamp-e27-9w-2700', COLD = 'lamp-e27-9w-4000', PRICE = 15_900;
async function bought(quantity: number) {
  const r = await buy(w.agent, { query: json('examples/queries/warm-bulbs-near.json'), quantity, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, fulfillment: 'pickup' });
  if (!r.ok) throw new Error(JSON.stringify(r.refusals));
  const id = r.agreementId as HashId;
  await w.shop.node.fact(id, 'ready');
  await near(l => handOut(w.shop.node, id, l), l => w.agent.answerMeeting(l, q => q.escrow === id && q.peerRole === 'seller'));
  await w.agent.deals.fact(id, 'received');
  await closed(id);
  return id;
}
async function byCourier(id: HashId) {
  const o = await askCourierReturn(w.agent, shopAt(), id, { from: order.zone, arbiters: w.buyerArbiters });
  const rid = await startReturn(w.agent, shopAt(), id, { ...o, address: order.address }, w.chain);
  await Promise.all([lockedForMe(rid), on(carrier(), () => carrier().myLines(rid).some(l => l.payout === 1 && !!l.opening) && w.carrier.node.hasLine(rid, 2, 'carrier'))]);
  expect((await near(l => handBack(w.agent, rid, l), async l => collectReturn(w.carrier.node, rid, l)))[0].ok).toBe(true);
  return { rid, fare: o.carrier.price.amount, sum: o.refund.amount };
}

test('exchange: the other lamp at the same price, the money stays where it was; then the other lamp is returned', async () => {
  const id = await bought(1), was = await balances();
  await expect(askReturn(w.agent, shopAt(), id, [{ sku: WARM, quantity: 1, for: 'paint-int-white-0.9' }])).rejects.toThrow('not another variant');
  await expect(askReturn(w.agent, shopAt(), id, [{ sku: WARM, quantity: 3, for: COLD }])).rejects.toThrow('left to return');
  const o = await askReturn(w.agent, shopAt(), id, [{ sku: WARM, quantity: 1, for: COLD }]);
  const x = await startReturn(w.agent, shopAt(), id, o, w.chain);
  await lockedForMe(x);
  await expect(giveExchange(w.shop.node, x, proximityPair()[0])).rejects.toThrow('nothing to exchange');
  await near(l => handBack(w.agent, x, l), l => acceptReturnAtCounter(w.shop.node, x, l));
  await on(shop(), () => w.shop.node.hasFact(x, 'handed_back', 'buyer'));
  expect((await near(l => giveExchange(w.shop.node, x, l), l => takeExchange(w.agent, x, l)))[0].ok).toBe(true);
  await closed(x);
  await settle(was, [0, 0, 0]);
  await expect(askReturn(w.agent, shopAt(), id, [{ sku: WARM, quantity: 1 }])).rejects.toThrow('left to return');
  const back = await askReturn(w.agent, shopAt(), id);
  expect(back.refund).toMatchObject({ amount: PRICE, items: [{ sku: COLD, quantity: 1 }] });
});

test('exchange: the shop took the goods and gave nothing — the money goes to the buyer', async () => {
  const id = await bought(1), was = await balances();
  const x = await startReturn(w.agent, shopAt(), id, await askReturn(w.agent, shopAt(), id, [{ sku: WARM, quantity: 1, for: COLD }]), w.chain);
  await lockedForMe(x);
  await near(l => handBack(w.agent, x, l), l => acceptReturnAtCounter(w.shop.node, x, l));
  await closed(x);
  await settle(was, [PRICE, -PRICE, 0]);
  await expect(askReturn(w.agent, shopAt(), id)).rejects.toThrow('already been returned');
});

test('by courier: the shop has looked at the goods — the buyer gets the price, the courier the fare from the shop', async () => {
  const id = await bought(1), was = await balances(), { rid, fare, sum } = await byCourier(id);
  expect(sum).toBe(PRICE);
  expect((await near(l => deliverReturn(w.carrier.node, rid, l), l => takeFromCourier(w.shop.node, rid, l)))[0].ok).toBe(true);
  expect((await acceptReturned(w.shop.node, rid)).ok).toBe(true);
  await settle(was, [sum, -sum - fare, fare]);
});

test('by courier: not brought to the shop in time — the buyer gets the price all the same, the courier nothing', async () => {
  const id = await bought(1), was = await balances(), { rid, sum } = await byCourier(id);
  await closed(rid);
  await settle(was, [sum, -sum, 0]);
});

test('by courier: something else came back — the shop disputes, the arbiter decides', async () => {
  const id = await bought(1), was = await balances(), { rid, fare } = await byCourier(id);
  await near(l => deliverReturn(w.carrier.node, rid, l), l => takeFromCourier(w.shop.node, rid, l));
  expect((await disputeReturned(w.shop.node, rid, 'the box is empty')).status).toBe('open');
  const drawn = await w.agent.drawnArbiter(rid), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a, fee = w.agent.arbiterSeat(rid)!.fee.amount;
  expect((await arb.rule(rid, { amounts: { buyer: 0, carrier: fare }, forfeit: ['seller'], reason: 'the courier signed for a full box and brought it sealed; the shop pays the fee' })).ok).toBe(true);
  await settle(was, [0, -fare - fee, fare]);
});
