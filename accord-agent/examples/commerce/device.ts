// Goods with delivery for a device agent (ADR 0110): it states what it needs, the cheapest suitable offer is found and bought
// for the owner. The owner's rules are checked against the shop's signed listing.
import { matchRecord, type Filter, type Json } from 'accord-core';
import type { Hit } from '../../src/index.ts';
import type { DeviceService } from '../../src/device.ts';
import { quotePurchase, executePurchase, type ChainRef } from './buy.ts';

/** So many of the cheapest finds are asked for a full quote with delivery. */
const QUOTES = 3;

/** want: { filters: conditions of the search, text?, quantity }. */
export const goodsForDevice = (o: { chain: ChainRef; arbiters: Parameters<typeof quotePurchase>[1]['arbiters']; policy?: Parameters<typeof executePurchase>[2]['policy']; schema?: string }): DeviceService => ({
  name: 'commerce',
  async prepare({ agent, place }, want) {
    const schema = o.schema ?? 'goods', quantity = Number(want.quantity ?? 1), { zone, address } = place;
    if (!zone || !address) throw new Error('the owner has not given a delivery address');
    if (!Number.isSafeInteger(quantity) || quantity < 1 || (!Array.isArray(want.filters) && typeof want.text !== 'string')) throw new Error('want: { filters and/or text, quantity }');
    const { hits } = await agent.searchEverywhere({ schema, type: 'commerce.listing', group: 'variant', ...(want.filters ? { filters: want.filters as unknown as Filter[] } : {}), ...(want.text ? { text: String(want.text) } : {}) });
    const priceOf = (h: Hit, v: number) => ((h.record.body as { variants?: { price?: { amount?: number } }[] }).variants?.[v]?.price?.amount) ?? Infinity;
    const list = hits.flatMap(h => (h.variants.length ? h.variants : [0]).map(v => ({ h, v }))).sort((a, b) => priceOf(a.h, a.v) - priceOf(b.h, b.v)).slice(0, QUOTES);
    if (!list.length) throw new Error('nothing suitable was found');
    const quoted = await Promise.allSettled(list.map(async x => ({ ...x, pq: await quotePurchase(agent, { hit: x.h, variant: x.v, quantity, zone, schema, arbiters: o.arbiters }) })));
    const good = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.pq.summary.total_max.amount - b.pq.summary.total_max.amount)[0];
    if (!good) throw new Error(`no shop gave a quote: ${(quoted[0] as PromiseRejectedResult).reason}`);
    const { h, v, pq } = good, s = pq.summary;
    return {
      service: 'commerce', seller: h.author, amount: s.total_max, title: `${s.title} × ${s.quantity}`,
      details: { item: s.title, sku: s.sku, quantity: s.quantity, goods_max: s.goods_max, delivery: s.delivery, total_max: s.total_max, eta_hours: s.eta_hours } as unknown as Json,
      valid_until: Date.parse(s.reserved_until),
      matches: filters => { const m = matchRecord(h.schema.body, { v: 0, schema: h.schema.id, type: 'commerce.listing', filters }, h.record); return !!m && (!m.variants.length || m.variants.includes(v)); },
      async run(onBehalf) {
        const r = await executePurchase(agent, pq, { address, zone, chain: o.chain, onBehalf, ...(o.policy ? { policy: o.policy } : {}) });
        if (!r.ok) throw new Error(`a party refused: ${r.refusals.map(x => x.reason).join('; ')}`);
        return { agreement: r.agreementId };
      },
    };
  },
});
