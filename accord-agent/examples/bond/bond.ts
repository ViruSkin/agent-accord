// Залог автора площадке (bond/v0) у агента человека: внести, вернуть, пожаловаться на чужую запись, дать объяснения арбитру.
import { commonArbiters, pickArbiter, createEnvelope, request, HttpChannel, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, type Did, type Json, type HashId, type Quote, type ArbiterCase } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { BOND_PROFILE, BOND_PAYOUT, MT_BOND_COMPLAINT, MT_BOND_COMPLAINT_OK, bondPlan, bondSeed, type BondQuoteTerms, type Complaint, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Peer { did: Did; url: string }
export interface Bond { id: HashId; deposit: Money; term_ms: number; until: string; arbiter: Did; arbiter_fee: number }

/** Что площадка хочет за залог (котировка). what — за что залог (объявление, очевидец). */
export async function bondTerms(agent: Agent, host: Peer, what: Json): Promise<{ quote: Quote; terms: BondQuoteTerms }> {
  const quote = await agent.deals.requestQuote(host.did, host.url, { what });
  return { quote, terms: quote.terms as unknown as BondQuoteTerms };
}

/**
 * Внести залог: арбитр — жребием из общих (у площадки — её список, у человека — арбитры, аккредитованные его
 * аккредиторами), плата которых не выше потолков обеих сторон. Сделка автор ↔ площадка ↔ арбитр, залог — в эскроу сети.
 */
export async function postBond(agent: Agent, host: Peer, what: Json, o: { chain: ChainRef; maxDeposit?: number; arbiters?: { did: Did; url: string }[] }): Promise<Bond> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const { quote, terms: t } = await bondTerms(agent, host, what);
  if (o.maxDeposit !== undefined && t.deposit.amount > o.maxDeposit) throw new Error(`залог ${t.deposit.amount / 100} выше согласия ${o.maxDeposit / 100}`);
  const mine = o.arbiters ?? (await agent.trust()).arbiters().map(a => ({ did: a.did, url: a.url }));
  const quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine.map(a => a.did))) {
    try { quotes.push(await agent.deals.requestArbiterQuote(d, mine.find(a => a.did === d)!.url, BOND_PROFILE, t.deposit as { amount: number; currency: string })); } catch { /* недоступен — не в жребии */ }
  }
  const fee = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const eligible = quotes.filter(q => fee(q) <= t.arbiter_fee_max).map(q => q.issuer);
  const pick = pickArbiter(eligible, bondSeed(quote.id));
  if (!pick) throw new Error('нет общего с площадкой арбитра с подходящей платой — без арбитра залог не вносим');
  const aq = quotes.find(q => q.issuer === pick)!;
  const at = aq.terms as unknown as { deal_key: Did; pay_to: BondQuoteTerms['pay_to'] };
  const ref = `bond:${quote.id}`;
  const terms = { what: { bond: t.what }, arbiter_quotes: quotes as unknown as Json,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.deposit.currency, plan: bondPlan(t.term_ms),
      keys: { author: agent.dealKey(ref), host: t.deal_key, arbiter: at.deal_key }, pay_to: { author: agent.payTo(), host: t.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: BOND_PROFILE, roles: { author: agent.did, host: host.did, arbiter: pick }, terms, quotes: [quote, aq],
    urls: { [host.did]: host.url, [pick]: mine.find(a => a.did === pick)!.url } });
  if (!res.ok) throw new Error(`залог не принят: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.deposit.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`залог не заблокирован: ${f.error}`);
  return { id: res.id, deposit: t.deposit, term_ms: t.term_ms, until: new Date(Date.now() + t.term_ms).toISOString(), arbiter: pick, arbiter_fee: fee(aq) };
}

/** Вернуть залог раньше срока (если нет спора). */
export async function withdrawBond(agent: Agent, id: HashId): Promise<void> {
  const r = await agent.deals.fact(id, 'withdrawn', {}, 'author');
  if (!r.ok && !/закрыт/.test(r.error ?? '')) throw new Error(`залог не возвращён: ${r.error}`);
}

/** Пожаловаться площадке на запись. Спор открывает площадка — своим залогом за арбитра. */
export async function complain(agent: Agent, host: Peer, c: { about: string; text: string; evidence: string[] }): Promise<Complaint> {
  const res = await request(new HttpChannel(host.url), agent.keys, createEnvelope(agent.keys, { to: host.did, type: MT_BOND_COMPLAINT, body: c as unknown as Json }), MT_BOND_COMPLAINT_OK);
  return res.body as unknown as Complaint;
}

/** Объяснения автора арбитру по спору о его залоге. */
export async function bondEvidence(agent: Agent, arbiter: Peer, id: HashId, text: string, data: Json = null): Promise<ArbiterCase> {
  const res = await request(new HttpChannel(arbiter.url), agent.keys, createEnvelope(agent.keys, { to: arbiter.did, type: MT_ARBITER_EVIDENCE, body: { agreement: id, text, data } }), MT_ARBITER_CASE);
  return res.body as unknown as ArbiterCase;
}
export { BOND_PAYOUT };
