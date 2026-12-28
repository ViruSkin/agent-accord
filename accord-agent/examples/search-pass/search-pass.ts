// Search subscription at a person's agent (search-pass/v0, ADR 0055, 0066): learn the tariffs, pay for a period through network escrow,
// get a pass to a one-time key and search with that key. The whole deal is run by a one-time identity, the same key:
// the quote, the offer, the deal key and the one-time payer wallet. The indexer learns neither the person's did nor their
// address; the money reaches the one-time wallet by a shielded transfer, and the operation limit is by the person's passport, anonymously.
import { factBy } from '../../../accord-chain/src/index.ts';
import { join } from 'node:path';
import { request, createEnvelope, HttpChannel, verifySearchPass, MT_INDEXER_PRICING, MT_INDEXER_PRICING_LIST, MT_INDEXER_PASS, MT_INDEXER_PASS_ISSUED,
  type Did, type Json, type HashId, type Pricing, type SearchPass } from 'accord-core';
import { Agent } from '../../src/agent.ts';
import { AgentDeals } from '../../src/deals.ts';
import { PASS_PROFILE, passPlan, type PassQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }

/** The indexer's tariffs (the same as in its journal as an accord.pricing record). */
export async function pricingOf(agent: Agent, ix: Peer): Promise<Pricing> {
  const r = await request(new HttpChannel(ix.url), agent.keys, createEnvelope(agent.keys, { to: ix.did, type: MT_INDEXER_PRICING, body: null }), MT_INDEXER_PRICING_LIST);
  return r.body as unknown as Pricing;
}

/**
 * Pay for a period: a pass to a new one-time key; from then on the agent searches at this indexer with that key. The payer is
 * the one-time wallet of the same key: the indexer cannot link the payment to the person or to their other passes.
 * If the indexer does not issue the pass in time, the money returns to the one-time wallet and from there to the owner.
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
    if (t.holder !== holder || t.plan.id !== plan) throw new Error('the quote is not for our key or has the wrong tariff');
    if (t.plan.price.amount > o.maxPrice) throw new Error(`price ${t.plan.price.amount / 100} is above the approved ${o.maxPrice / 100}`);
    const terms = { payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.plan.price.currency, plan: passPlan(),
      keys: { subscriber: pp.dealKey(ref).did, indexer: t.deal_key }, pay_to: { subscriber: pp.address, indexer: t.pay_to } } } as unknown as Json;
    const res = await deals.propose({ profile: PASS_PROFILE, roles: { subscriber: holder, indexer: ix.did }, terms, quotes: [quote], urls: { [ix.did]: ix.url } });
    if (!res.ok) throw new Error(`the indexer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
    pp.bind(ref, res.id);
    // the money goes to the one-time wallet by a shielded transfer: the network does not show from whom
    const sent = await agent.party!.wallet.send(pp.address, t.plan.price.amount, t.plan.price.currency);
    if (!sent.ok) throw new Error(`transfer to the one-time wallet: ${sent.error}`);
    await pp.wallet.waitBalance(t.plan.price.currency, t.plan.price.amount);
    const outcome = new Promise<'issued' | 'refund'>(r => { const off = pp.on(e => {
      if (e.escrow !== res.id) return;
      if (factBy(e, 'issued', 'indexer')) { off(); r('issued'); }
      if (e.kind === 'refundable') { off(); r('refund'); }
    }); });
    const f = await deals.fund(res.id, [{ cap: t.plan.price.amount, to: t.pay_to }]);
    if (!f.ok) { await pp.sweep(agent.payTo()); throw new Error(`the payment was not locked: ${f.error}`); }
    if (await outcome === 'refund') { await pp.sweep(agent.payTo()); throw new Error('the indexer did not issue the pass in time: the money was returned'); }
    const got = await request(new HttpChannel(ix.url), me, createEnvelope(me, { to: ix.did, type: MT_INDEXER_PASS, body: null }), MT_INDEXER_PASS_ISSUED);
    const v = verifySearchPass((got.body as { pass?: unknown } | null)?.pass, { issuer: ix.did, holder });
    if (!v.ok) { keep = true; throw new Error(`the pass failed verification: ${v.errors.join('; ')}`); }
    agent.useSearchPass(v.pass);
    return { id: res.id, pass: v.pass };
  } finally { if (!keep) pp.close(); }
}
