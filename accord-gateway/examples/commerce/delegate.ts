// Goods for delegates (ADR 0110): a refrigerator, a printer, a bot state what they need — the gateway finds the cheapest
// suitable offer with delivery. The rules are checked against the shop's signed listing, not the device's words.
import { matchRecord, type Filter, type Json } from 'accord-core';
import type { Hit } from '../../../accord-agent/src/index.ts';
import { quotePurchase, executePurchase } from '../../../accord-agent/examples/commerce/buy.ts';
import type { DelegateService } from '../../src/delegates.ts';
import { payeeOf } from '../../src/tools.ts';
import type { CommerceOptions } from './purchase.ts';

/** So many of the cheapest finds are asked for a full quote with delivery. */
const QUOTES = 3;

/** want: { filters: conditions of the search, text?, quantity }. */
export const goodsForDelegates = (o: CommerceOptions): DelegateService => ({
  name: 'goods',
  async prepare(gw, want) {
    const owner = gw.owner(), schema = o.schema ?? 'goods', quantity = Number(want.quantity ?? 1);
    if (!owner.zone || !owner.address) throw new Error('the person\'s area and delivery address are not set');
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('quantity');
    if (!Array.isArray(want.filters) && typeof want.text !== 'string') throw new Error('want: { filters and/or text, quantity }');
    const { hits } = await gw.agent.searchEverywhere({ schema, type: 'commerce.listing', group: 'variant', ...(want.filters ? { filters: want.filters as unknown as Filter[] } : {}), ...(want.text ? { text: String(want.text) } : {}) });
    const priceOf = (h: Hit, v: number) => ((h.record.body as { variants?: { price?: { amount?: number } }[] }).variants?.[v]?.price?.amount) ?? Infinity;
    const list = hits.flatMap(h => (h.variants.length ? h.variants : [0]).map(v => ({ h, v }))).sort((a, b) => priceOf(a.h, a.v) - priceOf(b.h, b.v)).slice(0, QUOTES);
    if (!list.length) throw new Error('nothing suitable was found');
    const quoted = await Promise.allSettled(list.map(async x => ({ ...x, pq: await quotePurchase(gw.agent, { hit: x.h, variant: x.v, quantity, zone: owner.zone!, schema, arbiters: o.arbiters }) })));
    const good = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.pq.summary.total_max.amount - b.pq.summary.total_max.amount)[0];
    if (!good) throw new Error(`no shop gave a quote: ${(quoted[0] as PromiseRejectedResult).reason}`);
    const { h, v, pq } = good, s = pq.summary;
    return {
      service: 'goods', seller: h.author, amount: s.total_max, title: `${s.title} × ${s.quantity}`,
      details: { item: s.title, sku: s.sku, quantity: s.quantity, goods_max: s.goods_max, delivery: s.delivery, total_max: s.total_max, eta_hours: s.eta_hours } as unknown as Json,
      payment: { payee: payeeOf(h), amount: s.total_max, items: [{ id: s.sku, title: s.title, quantity: s.quantity }] },
      valid_until: Date.parse(s.reserved_until),
      matches: filters => { const m = matchRecord(h.schema.body, { v: 0, schema: h.schema.id, type: 'commerce.listing', filters }, h.record); return !!m && (!m.variants.length || m.variants.includes(v)); },
      async run() {
        const r = await executePurchase(gw.agent, pq, { address: gw.owner().address as Record<string, Json>, zone: owner.zone!, chain: o.chain, ...(o.policy ? { policy: o.policy } : {}) });
        if (!r.ok) throw new Error(`a party refused: ${r.refusals.map(x => x.reason).join('; ')}`);
        return { agreement: r.agreementId, role: 'buyer' };
      },
    };
  },
});
