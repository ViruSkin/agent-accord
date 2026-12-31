// Restaurant food for a device agent (ADR 0110): a dish is found near the owner's home, the kitchen and a courier agree to one order
// (profile food/v0, ADR 0038), and the device at the door receives the bag. With arbiters given, the owner can dispute the order (ADR 0158).
import { matchRecord, type Did, type Filter, type HashId, type Json } from 'accord-core';
import { sameJson } from 'accord-core';
import type { Hit } from '../../src/index.ts';
import { quoteKitchen, quoteCourier, orderFood, bags, type ChainRef } from './order.ts';
import { arbiterPayout, bagHash, kitchenRole, kitchensIn, type FoodTiming, type KitchenQuoteTerms } from './profile.ts';
import type { DeviceService } from '../../src/device.ts';
import type { TrustedArbiters } from '../../../accord-chain/src/index.ts';
import { disputeKit } from '../dispute.ts';

/** So many of the cheapest finds are asked for a quote. */
const QUOTES = 3;

/** want: { filters and/or text, quantity } — which dish and how many portions. */
export const foodForDevice = (o: { chain: ChainRef; timing: FoodTiming; radius_m?: number; arbiters?: TrustedArbiters }): DeviceService => ({
  name: 'food',
  ...(o.arbiters ? { dispute: disputeKit('buyer', x => arbiterPayout(kitchensIn(x.roles), (x.terms as unknown as { timing: FoodTiming }).timing)) } : {}),
  async prepare({ agent, place }, want) {
    const { zone, address } = place, quantity = Number(want.quantity ?? 1);
    if (!zone || !address) throw new Error('the owner has not given a delivery address');
    if (!Number.isSafeInteger(quantity) || quantity < 1 || (!Array.isArray(want.filters) && typeof want.text !== 'string')) throw new Error('want: { filters and/or text, quantity }');
    const near = { ...zone, radius_m: o.radius_m ?? 5_000 };
    const dishes = (await agent.searchEverywhere({ schema: 'meals', type: 'meals.dish', near, ...(want.filters ? { filters: want.filters as unknown as Filter[] } : {}), ...(want.text ? { text: String(want.text) } : {}) })).hits;
    const dish = (h: Hit) => h.record.body as unknown as { code: string; title: string; price: { amount: number } };
    const list = dishes.sort((a, b) => dish(a).price.amount - dish(b).price.amount).slice(0, QUOTES);
    if (!list.length) throw new Error('nothing suitable was found nearby');
    const couriers = (await agent.searchEverywhere({ schema: 'meals', type: 'meals.courier', near })).hits;
    const cheapest = async <T>(what: string, xs: Promise<T>[], price: (x: T) => number): Promise<T> => {
      const r = await Promise.allSettled(xs), ok = r.flatMap(x => x.status === 'fulfilled' ? [x.value] : []).sort((a, b) => price(a) - price(b))[0];
      if (!ok) throw new Error(`no ${what} gave a quote: ${(r[0] as PromiseRejectedResult | undefined)?.reason ?? 'none nearby'}`);
      return ok;
    };
    const [{ h, k }, c] = await Promise.all([
      cheapest('kitchen', list.map(async h => ({ h, k: await quoteKitchen(agent, h, [{ code: dish(h).code, qty: quantity }]) })), x => x.k.price.total.amount),
      cheapest('courier', couriers.slice(0, QUOTES).map(x => quoteCourier(agent, x, 1)), x => x.price.amount)]);
    const total = { amount: k.price.total.amount + c.price.amount, currency: c.price.currency };
    return {
      service: 'food', seller: k.did, amount: total, title: `${dish(h).title} × ${quantity}`,
      details: { kitchen: k.name, dish: dish(h).title, quantity, food: k.price.total, delivery: c.price, total } as unknown as Json,
      valid_until: Math.min(Date.parse(k.quote.expires_at), Date.parse(c.quote.expires_at)),
      matches: filters => !!matchRecord(h.schema.body, { v: 0, schema: h.schema.id, type: 'meals.dish', filters }, h.record),
      async run(onBehalf) { return { agreement: await orderFood(agent, [k], c, { chain: o.chain, timing: o.timing, ...(o.arbiters ? { arbiters: o.arbiters } : {}), drop: { ...zone, note: Object.values(address).filter(x => typeof x === 'string').join(', ') }, onBehalf }) }; },
    };
  },
  // at the door: a bag of our own kitchen, sealed with what was ordered
  async act({ agent }, agreement, hash) {
    const id = agreement as HashId, offer = agent.deals.agreement(id)!.offer;
    const all = await bags(agent, id), k = all.findIndex(b => b && bagHash(b) === hash), bag = all[k], kitchen: Did | undefined = offer.roles[kitchenRole(k)];
    if (!bag || !kitchen) return false;
    const ordered = (offer.quotes.find(q => q.issuer === kitchen)!.terms as unknown as KitchenQuoteTerms).items;
    return bag.part === k && bag.kitchen === kitchen && sameJson(bag.items, ordered);
  },
});
