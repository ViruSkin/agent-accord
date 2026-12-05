// Подписка на поиск у агента человека (search-pass/v0, ADR 0055): узнать тарифы, оплатить период через эскроу сети,
// получить пропуск на одноразовый ключ и искать этим ключом — запросы не подписаны did человека.
import { request, createEnvelope, HttpChannel, verifySearchPass, MT_INDEXER_PRICING, MT_INDEXER_PRICING_LIST, MT_INDEXER_PASS, MT_INDEXER_PASS_ISSUED,
  type Did, type Json, type HashId, type Pricing, type SearchPass } from 'aox-core';
import type { Agent } from '../../src/agent.ts';
import { PASS_PROFILE, passPlan, type PassQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }

/** Тарифы индексатора (те же, что в его журнале записью aox.pricing). */
export async function pricingOf(agent: Agent, ix: Peer): Promise<Pricing> {
  const r = await request(new HttpChannel(ix.url), agent.keys, createEnvelope(agent.keys, { to: ix.did, type: MT_INDEXER_PRICING, body: null }), MT_INDEXER_PRICING_LIST);
  return r.body as unknown as Pricing;
}

/** Оплатить период: пропуск на новый одноразовый ключ; дальше агент ищет у этого индексатора этим ключом. */
export async function buySearchPass(agent: Agent, ix: Peer, plan: string, o: { chain: ChainRef; maxPrice: number; after?: string }): Promise<{ id: HashId; pass: SearchPass }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const holder = agent.holderKey(`search-pass:${crypto.randomUUID()}`);
  const quote = await agent.deals.requestQuote(ix.did, ix.url, { plan, holder, ...(o.after ? { after: o.after } : {}) });
  const t = quote.terms as unknown as PassQuoteTerms;
  if (t.holder !== holder || t.plan.id !== plan) throw new Error('котировка не на наш ключ или не тот тариф');
  if (t.plan.price.amount > o.maxPrice) throw new Error(`цена ${t.plan.price.amount / 100} выше согласия ${o.maxPrice / 100}`);
  const ref = `search-pass:${quote.id}`;
  const terms = { payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.plan.price.currency, plan: passPlan(),
    keys: { subscriber: agent.dealKey(ref), indexer: t.deal_key }, pay_to: { subscriber: agent.payTo(), indexer: t.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PASS_PROFILE, roles: { subscriber: agent.did, indexer: ix.did }, terms, quotes: [quote], urls: { [ix.did]: ix.url } });
  if (!res.ok) throw new Error(`индексатор не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const issued = new Promise<void>(r => { const off = agent.party!.on(e => { if (e.escrow === res.id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued') { off(); r(); } }); });
  const f = await agent.deals.fund(res.id, [{ cap: t.plan.price.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  await issued;
  const k = agent.holderKeys(holder);
  const got = await request(new HttpChannel(ix.url), k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_PASS, body: null }), MT_INDEXER_PASS_ISSUED);
  const v = verifySearchPass((got.body as { pass?: unknown } | null)?.pass, { issuer: ix.did, holder });
  if (!v.ok) throw new Error(`пропуск не проверяется: ${v.errors.join('; ')}`);
  agent.useSearchPass(v.pass);
  return { id: res.id, pass: v.pass };
}
