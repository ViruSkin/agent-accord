// Changing money (ADR 0087): two currencies in one deal. Both sides are paid at the same moment, or everybody keeps their own.
import { fxRegistryPolicy } from '../../../accord-verifier/examples/fx-registry/policy.ts';
import { Exchanger, publishPairs } from '../../../accord-node/examples/exchange/exchanger-service.ts';
import { bestExchange, exchange as change, quoteExchange, type CheckedExchange } from '../../../accord-agent/examples/exchange/exchange.ts';
import { closed, FOREIGN, MINUTE, type StartSphere } from './site.ts';

export const exchange: StartSphere = async s => {
  const registry = await s.registry('fx-registry', 'Registry of Exchangers', fxRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-exchange', 'Rates Index', 'exchange-indexer', { require_credential: ['organization', 'person'] });
  for (const [id, name, rate] of [['fx-promthep', 'Promthep Exchange', 38.2], ['fx-old-town', 'Old Town Money', 38.55], ['fx-beach', 'Sandy Money', 37.9]] as const) {
    let x!: Exchanger;
    const m = await s.member({ id, role: 'exchanger', name, from: registry, claims: { legal_name: name, fx_license: true }, cash: { [s.currency]: 500_000_000 }, where: { profile: { description: `Euros at ${rate} baht` } },
      serve: n => { x = new Exchanger(n, { chains: [s.chain.did], pairs: [{ give: FOREIGN, get: s.currency, rate_e6: Math.round(rate * 1e6), min: 10_00, max: 2_000_00 }], deposit_ms: MINUTE }); return { behavior: x.behavior() }; } });
    await m.node.fetchSchemas(ix.did, ix.url);
    await publishPairs(x, ix.did, { name });
    await m.node.register(ix.did, ['organization', 'legal_name']);
  }
  const me = await s.person({ id: 'traveller', name: 'Lena Vogel', from: registry, area: 'Patong', indexers: [ix], cash: { [FOREIGN]: 5_000_000 } });

  return { id: 'exchange', async story(t) {
    const give = { amount: t.r.int(5, 30) * 10_00, currency: FOREIGN };
    const { hits } = await me.searchEverywhere({ schema: 'exchange', type: 'exchange.pair', filters: [{ path: 'give', op: 'eq', value: FOREIGN }, { path: 'get', op: 'eq', value: s.currency }] });
    const offers: CheckedExchange[] = [];
    for (const h of hits) offers.push(await quoteExchange(me, h, { give, get: s.currency }));
    const best = bestExchange(offers);
    if (!best) throw new Error('nobody changes euros');
    const { id, done } = await change(me, best, { chain: s.chain }), r = await done;
    t.log(`exchange: €${give.amount / 100} ${r.result === 'exchanged' ? `for ฿${r.got.amount / 100}` : 'came back'}`);
    await closed(me.party!, id);
  } };
};
