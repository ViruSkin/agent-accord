// Ready meals (ADR 0038): one order from one or two kitchens and a courier; nobody cooks until everybody has agreed.
import { proximityPair, type HashId } from 'accord-core';
import { foodRegistryPolicy } from '../../../accord-verifier/examples/food-registry/policy.ts';
import { Kitchen, publishMenu, type Dish } from '../../../accord-node/examples/food/kitchen-service.ts';
import { Courier, publishCourier } from '../../../accord-node/examples/food/courier-service.ts';
import type { Cuisine } from '../../../accord-node/examples/food/profile.ts';
import { acceptFood, bags, isCommitted, orderFood, quoteCourier, quoteKitchen, signBag } from '../../../accord-agent/examples/food/order.ts';
import { areaByName } from '../phuket.ts';
import { offset } from '../random.ts';
import { closed, must, until, type StartSphere } from './site.ts';

export const food: StartSphere = async s => {
  const registry = await s.registry('food-registry', 'Registry of Kitchens and Couriers', foodRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-meals', 'Meals Index', 'meals-indexer', { require_credential: ['organization', 'person'] });
  const baht = (n: number) => ({ amount: n * 100, currency: s.currency });
  const rules = { chains: [s.chain.did], trust: () => s.feed.view, arbiters: s.accepted, claim_ms: 15_000 }, kata = areaByName('Kata').geo;
  const kitchen = async (id: string, name: string, cuisine: Cuisine, dishes: [string, string, number, boolean][]) => {
    let k!: Kitchen;
    const menu: Dish[] = dishes.map(([code, title, price, veg]) => ({ code, title, cuisine, price: baht(price), veg }));
    const m = await s.member({ id, role: 'kitchen', name, from: registry, claims: { legal_name: name, food_license: true }, where: { profile: { description: dishes.map(d => d[1]).join(', ') } },
      serve: n => { k = new Kitchen(n, { ...rules, menu, location: kata, cook_ms: 5_000 }); return { behavior: k.behavior(), extra: k.handlers() }; } });
    await k.node.fetchSchemas(ix.did, ix.url);
    await publishMenu(k, ix.did, { name, cuisine });
    await k.node.register(ix.did, ['organization', 'legal_name']);
    const cooking = new Set<string>(), wait = new Map<string, () => void>();
    k.onStart(id => { cooking.add(id); wait.get(id)?.(); wait.delete(id); });
    /** Everybody has confirmed, the kitchen has begun. */
    const begun = (id: HashId) => new Promise<void>(r => { if (cooking.has(id)) r(); else wait.set(id, r); });
    return { k, menu, begun, at: { author: k.did, url: m.url } };
  };
  const kitchens = [
    await kitchen('kitchen-thai', 'Krua Andaman', 'thai', [['pad-thai', 'Pad Thai with shrimp', 120, false], ['som-tam', 'Som Tam', 80, true], ['green-curry', 'Green curry', 140, false]]),
    await kitchen('kitchen-sushi', 'Sushi Kata', 'japanese', [['salmon-set', 'Salmon set, 12 pieces', 350, false], ['miso', 'Miso soup', 70, true]]),
  ];
  let courier!: Courier;
  const cm = await s.member({ id: 'food-courier', role: 'courier', name: 'Niran, courier', from: registry, kind: 'person', claims: { name: 'Niran', document: { country: 'TH', number: 'courier-niran' } }, where: { profile: { description: 'Meals by motorbike around Kata and Karon' } },
    serve: n => { courier = new Courier(n, { ...rules, location: kata, radius_m: 10_000, base: baht(40), per_pickup: baht(20), ride_ms: 5_000 }); return { behavior: courier.behavior(), extra: courier.handlers() }; } });
  await courier.node.fetchSchemas(ix.did, ix.url);
  await publishCourier(courier, ix.did, 'Niran');
  await courier.node.register(ix.did, ['human']);
  const me = await s.person({ id: 'eater', name: 'Liam Murphy', from: registry, area: 'Kata', indexers: [ix] }), phone = me.party!;
  const timing = { accept_ms: 60_000, ready_ms: 150_000, deliver_ms: 240_000 };

  return { id: 'food', async story(t) {
    const from = t.r.chance(0.5) ? kitchens : [t.r.pick(kitchens)];
    await me.searchEverywhere({ schema: 'meals', type: 'meals.dish', filters: [{ path: 'cuisine', op: 'eq', value: from[0]!.menu[0]!.cuisine }], near: { ...kata, radius_m: 5_000 } });
    const parts = from.map(k => ({ ...k, items: [{ code: t.r.pick(k.menu).code, qty: t.r.int(1, 2) }] }));
    const quotes = [];
    for (const p of parts) quotes.push(await quoteKitchen(me, p.at, p.items));
    const id: HashId = await orderFood(me, quotes, await quoteCourier(me, { author: courier.did, url: cm.url }, parts.length), { chain: s.chain, timing, drop: { ...offset(kata, t.r.int(100, 900), t.r.int(0, 359)), note: `villa ${t.r.int(1, 40)}` }, arbiters: s.arbiters });
    t.log(`food: ${parts.map(p => p.menu.find(d => d.code === p.items[0]!.code)!.title).join(' and ')}`);
    await until(phone, id, d => !!d.closed || isCommitted(me, id));
    if (!isCommitted(me, id)) return t.log('food: not everybody agreed, the money is back');
    await Promise.all(parts.map(p => p.begun(id)));
    await t.pause(4, 8);
    for (const [i, p] of parts.entries()) { p.k.ready(id); must(await courier.pickUp(id, i), 'the bag is picked up'); }
    await t.pause(4, 8);
    for (const [i, p] of parts.entries()) {
      const bag = (await bags(me, id))[i]!, [door, hand] = proximityPair();
      const [r] = await Promise.all([courier.deliver(id, i, door), signBag(me, id, i, bag, p.items, hand)]);
      must(r, 'the bag is handed over');
    }
    if (t.r.chance(0.7)) { await t.pause(2, 5); await acceptFood(me, id); }
    await closed(phone, id);
  } };
};
