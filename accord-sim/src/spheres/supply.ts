// Purchases of enterprises (ADR 0167): a tender with sealed bids, points decide, the winner delivers by a meeting at the gate and is paid when it is checked.
import { proximityPair, serveParticipant, type AuctionLot } from 'accord-core';
import { worksRegistryPolicy } from '../../../accord-verifier/examples/works-registry/policy.ts';
import { Supplier, type FoundTender } from '../../../accord-node/examples/supply/supplier.ts';
import { Procurement } from '../../../accord-agent/examples/supply/buyer.ts';
import type { Node } from '../../../accord-node/src/index.ts';
import { closed, DAY, MINUTE, type StartSphere } from './site.ts';

const NEEDS = [['Paper boxes for takeaway', 'packaging', 'pcs', 2_000, 1_000], ['Cotton towels for a hotel', 'textile', 'pcs', 300, 9_000], ['Coffee beans, medium roast', 'food', 'kg', 60, 45_000]] as const;

export const supply: StartSphere = async s => {
  const registry = await s.registry('trade-registry', 'Registry of Enterprises', worksRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-supply', 'Tender Board', 'supply-indexer', { require_credential: ['organization', 'person'] });
  const company = await s.member({ id: 'enterprise', role: 'enterprise', name: 'Andaman Hotels Group', from: registry, claims: { legal_name: 'Andaman Hotels Group' }, where: { profile: { description: 'Buys by open tenders' } }, serve: () => ({}) });
  const suppliers = await Promise.all((['Siam Supply House', 'Island Wholesale'] as const).map(async (name, i) => {
    let x!: Supplier;
    const m = await s.member({ id: `supplier-${i + 1}`, role: 'supplier', name, from: registry, claims: { legal_name: name }, where: { profile: { description: 'Wholesale supplies' } }, connected: true,
      serve: (n: Node) => { x = new Supplier(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted }); return { behavior: x.behavior(), extra: x.handlers() }; } });
    s.onStop(() => x.stop());
    await m.node.fetchSchemas(ix.did, ix.url);
    await x.publish(ix.did, { name, categories: [...new Set(NEEDS.map(n => n[1]))] });
    await m.node.register(ix.did, ['organization', 'legal_name']);
    return { x, url: m.url };
  }));
  const me = await s.person({ id: 'procurement', name: 'Anan Wattana', from: registry, area: 'Kathu', indexers: [ix], funds: 1_000_000_000 }), phone = me.party!;
  const o: Procurement['o'] = { chain: s.chain, arbiters: s.arbiters, chains: s.trustedChains, publicUrl: '' }, p = new Procurement(me, o);
  const srv = serveParticipant({ keys: me.keys, handlers: { ...me.handlers(p.behavior() as never), ...p.handlers() }, port: 0, hostname: '127.0.0.1' });
  o.publicUrl = `http://127.0.0.1:${srv.port}`;
  s.onStop(() => { p.stop(); srv.stop(true); });
  if (!await me.acceptPower(company.node.grantPower(me.did, { profiles: ['supply'], roles: ['buyer'] }, { ttlMs: 365 * DAY }))) throw new Error('the power of attorney is not accepted');

  return { id: 'supply', async story(t) {
    const [title, category, unit, quantity, price] = t.r.pick(NEEDS);
    let lot: AuctionLot | null = null;
    const heard = suppliers.map(({ x }) => new Promise<FoundTender>(r => { const w = x.watchTenders(ix.did, [{ path: 'category', op: 'eq', value: category }], f => { if (lot && f.lot.lot === lot.lot) { w.close(); r(f); } }); }));
    await t.pause(1, 2);   // the subscriptions are in place
    lot = p.draft({ title, description: title, require: [], category, unit, quantity, per: 1, for: company.did, batches: { count: 1, every_ms: 2 * MINUTE, lead_ms: 2 * MINUTE }, late: { tiers: [{ after_ms: 0, bp: 1_000 }], drop_ms: 5 * MINUTE }, accept_ms: MINUTE,
      guarantee: { supplier_bp: 1_000, buyer_bp: 500 }, delivery: 'supplier', place: 'Phuket', currency: s.currency, max_price: price * 2, min_price: Math.round(price / 4), deposit: 50_000, close_ms: 30_000, reveal_ms: 15_000, pay_ms: 5 * MINUTE,
      score: { price: 7_000, criteria: [{ name: 'lead_ms', weight: 3_000, best: 30_000, worst: 120_000 }] } });
    await p.announce(ix.did, lot);
    t.log(`supply: a tender for ${quantity} ${unit}, ${title.toLowerCase()}`);
    const found = await Promise.all(heard);
    await Promise.all(suppliers.map(({ x }, i) => x.bid(found[i]!, { price: Math.round(price * t.r.int(80, 120) / 100), values: { lead_ms: t.r.int(60, 110) * 1_000 }, chain: s.chain, arbiters: s.arbiters })));
    await p.whenDecided(lot.lot);
    const win = p.winners(lot.lot)[0];
    if (!win) return t.log('supply: nobody has won');
    const w = suppliers.find(y => y.x.did === win.supplier)!, contract = await p.sign(lot.lot, 0, { url: w.url });
    t.log(`supply: the winner is ${w.x.node.config().name}, ฿${win.price / 100} for one`);
    await w.x.until(() => w.x.contracts()[contract]);
    const batch = await p.order(contract, 0);
    await w.x.until(() => w.x.batch(contract, 0) === batch);
    await t.pause(6, 12);
    const [gate, dock] = proximityPair();
    await Promise.all([w.x.deliver(batch, { summary: 'on pallets, as ordered', link: gate }), p.receive(batch, dock)]);
    await t.pause(3, 6);
    await p.accept(batch);
    await closed(phone, batch);
    await Promise.all([p.finish(contract), w.x.finish(contract)]);
    await closed(phone, contract);
  } };
};
