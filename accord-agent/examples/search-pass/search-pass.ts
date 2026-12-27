// Подписка на поиск у агента человека (search-pass/v0, ADR 0055, 0066): узнать тарифы, оплатить период через эскроу сети,
// получить пропуск на одноразовый ключ и искать этим ключом. Всю сделку ведёт одноразовая личность — тот же ключ:
// котировка, предложение, ключ сделки и одноразовый кошелёк-плательщик. Индексатор не узнаёт ни did человека, ни его
// адрес; деньги приходят в одноразовый кошелёк закрытым переводом, лимит операций — по паспорту человека, анонимно.
import { join } from 'node:path';
import { request, createEnvelope, HttpChannel, verifySearchPass, MT_INDEXER_PRICING, MT_INDEXER_PRICING_LIST, MT_INDEXER_PASS, MT_INDEXER_PASS_ISSUED,
  type Did, type Json, type HashId, type Pricing, type SearchPass } from 'accord-core';
import { Agent } from '../../src/agent.ts';
import { AgentDeals } from '../../src/deals.ts';
import { PASS_PROFILE, passPlan, type PassQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }

/** Тарифы индексатора (те же, что в его журнале записью accord.pricing). */
export async function pricingOf(agent: Agent, ix: Peer): Promise<Pricing> {
  const r = await request(new HttpChannel(ix.url), agent.keys, createEnvelope(agent.keys, { to: ix.did, type: MT_INDEXER_PRICING, body: null }), MT_INDEXER_PRICING_LIST);
  return r.body as unknown as Pricing;
}

/**
 * Оплатить период: пропуск на новый одноразовый ключ; дальше агент ищет у этого индексатора этим ключом. Плательщик —
 * одноразовый кошелёк того же ключа: индексатор не может связать оплату ни с человеком, ни с его другими пропусками.
 * Индексатор не выдал пропуск к сроку — деньги вернутся в одноразовый кошелёк и уйдут оттуда владельцу.
 */
export async function buySearchPass(agent: Agent, ix: Peer, plan: string, o: { chain: ChainRef; maxPrice: number; after?: string }): Promise<{ id: HashId; pass: SearchPass }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `search-pass:${crypto.randomUUID()}`;
  const holder = agent.holderKey(ref), me = agent.holderKeys(holder);
  const pp = await agent.party!.oneTime(me, ref);
  let keep = false;
  try {
    const deals = new AgentDeals(join(agent.dir, 'one-time', ref.replace(/[^\w.-]/g, '_')), me, u => new HttpChannel(u), pp);
    const quote = await deals.requestQuote(ix.did, ix.url, { plan, holder, ...(o.after ? { after: o.after } : {}) });
    const t = quote.terms as unknown as PassQuoteTerms;
    if (t.holder !== holder || t.plan.id !== plan) throw new Error('котировка не на наш ключ или не тот тариф');
    if (t.plan.price.amount > o.maxPrice) throw new Error(`цена ${t.plan.price.amount / 100} выше согласия ${o.maxPrice / 100}`);
    const terms = { payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.plan.price.currency, plan: passPlan(),
      keys: { subscriber: pp.dealKey(ref).did, indexer: t.deal_key }, pay_to: { subscriber: pp.address, indexer: t.pay_to } } } as unknown as Json;
    const res = await deals.propose({ profile: PASS_PROFILE, roles: { subscriber: holder, indexer: ix.did }, terms, quotes: [quote], urls: { [ix.did]: ix.url } });
    if (!res.ok) throw new Error(`индексатор не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
    pp.bind(ref, res.id);
    // деньги — в одноразовый кошелёк закрытым переводом: в сети не видно, от кого
    const sent = await agent.party!.wallet.send(pp.address, t.plan.price.amount, t.plan.price.currency);
    if (!sent.ok) throw new Error(`перевод в одноразовый кошелёк: ${sent.error}`);
    await pp.wallet.waitBalance(t.plan.price.currency, t.plan.price.amount);
    const outcome = new Promise<'issued' | 'refund'>(r => { const off = pp.on(e => {
      if (e.escrow !== res.id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued') { off(); r('issued'); }
      if (e.kind === 'refundable') { off(); r('refund'); }
    }); });
    const f = await deals.fund(res.id, [{ cap: t.plan.price.amount, to: t.pay_to }]);
    if (!f.ok) { await pp.sweep(agent.payTo()); throw new Error(`оплата не заблокирована: ${f.error}`); }
    if (await outcome === 'refund') { await pp.sweep(agent.payTo()); throw new Error('индексатор не выдал пропуск к сроку — деньги вернулись'); }
    const got = await request(new HttpChannel(ix.url), me, createEnvelope(me, { to: ix.did, type: MT_INDEXER_PASS, body: null }), MT_INDEXER_PASS_ISSUED);
    const v = verifySearchPass((got.body as { pass?: unknown } | null)?.pass, { issuer: ix.did, holder });
    if (!v.ok) { keep = true; throw new Error(`пропуск не проверяется: ${v.errors.join('; ')}`); }
    agent.useSearchPass(v.pass);
    return { id: res.id, pass: v.pass };
  } finally { if (!keep) pp.close(); }
}
