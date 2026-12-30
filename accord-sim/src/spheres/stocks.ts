// Shares (ADR 0093): sealed orders, one price for everybody at the close, shares against money directly between the buyer and the seller.
import { stocksRegistryPolicy } from '../../../accord-verifier/examples/stocks-registry/policy.ts';
import { publishListings, Venue } from '../../../accord-node/examples/stocks/venue-service.ts';
import { placeOrder, quotePeriod, stopOrders } from '../../../accord-agent/examples/stocks/invest.ts';
import { closed, SHARES, type StartSphere } from './site.ts';

const COMPANIES = [['Andaman Ports', 100], ['Bay Energy', 60]] as const;

export const stocks: StartSphere = async s => {
  const registry = await s.registry('stocks-registry', 'Registry of Investors', stocksRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-stocks', 'Shares Index', 'stocks-indexer', { require_credential: ['organization', 'person'] });
  let venue!: Venue;
  const m = await s.member({ id: 'venue', role: 'venue', name: 'Phuket Share Market', from: registry, claims: { legal_name: 'Phuket Share Market', venue_license: true }, where: { profile: { description: 'Shares of the companies of the island' } },
    serve: n => { venue = new Venue(n, { chains: [s.chain.did], arbiters: s.accepted, reveal_window_ms: 15_000, settle_ms: 60_000, margin_bp: 1_000 }); return { behavior: venue.behavior() }; } });
  venue.onResult(r => { if (r.price) s.prices.set(r.asset, r); });
  s.onStop(() => venue.stop());
  await m.node.fetchSchemas(ix.did, ix.url);
  await publishListings(venue, ix.did, { name: 'Phuket Share Market' }, SHARES.map((asset, i) => ({ asset, name: COMPANIES[i]![0], currency: s.currency })));
  await m.node.register(ix.did, ['organization', 'legal_name']);
  const shares = { [SHARES[0]!]: 50_000, [SHARES[1]!]: 50_000 };
  const people = await Promise.all(([['investor-1', 'Nina Berg'], ['investor-2', 'Omar Haddad'], ['investor-3', 'Suda Chai'], ['investor-4', 'Victor Lim']] as const)
    .map(([id, name]) => s.person({ id, name, from: registry, area: 'Phuket Town', indexers: [ix], cash: shares })));
  s.onStop(() => people.forEach(stopOrders));

  return { id: 'stocks', async story(t) {
    const i = t.r.int(0, 1), asset = SHARES[i]!, [name, about] = COMPANIES[i]!;
    venue.openPeriod(asset, s.currency, Date.now() + 40_000);
    const orders = await Promise.all(people.map(async (a, k) => {
      const buys = k < 2, limit = Math.round(about * (100 + (buys ? t.r.int(0, 8) : -t.r.int(0, 8))));
      const o = await placeOrder(a, await quotePeriod(a, { venue: venue.did, url: m.url, asset }), { order: { side: buys ? 'buy' : 'sell', qty: t.r.int(8, 15) * 10, limit }, chain: s.chain, arbiters: s.arbiters });
      return { a, o };
    }));
    t.log(`stocks: ${name}, ${orders.length} sealed orders`);
    const done = await Promise.all(orders.map(x => x.o.done)), first = done.find(r => r.result === 'filled');
    t.log(`stocks: ${first?.result === 'filled' ? `one price for everybody, ฿${first.price / 100}` : 'no price this time'}`);
    await Promise.all(orders.map(x => closed(x.a.party!, x.o.id)));
  } };
};
