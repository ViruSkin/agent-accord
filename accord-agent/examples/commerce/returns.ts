// Order cancellation and purchase return at the buyer's agent (commerce/v1, commerce/return/v1).
// Cancellation is a `cancel` fact before the order is handed over: the network refunds the money, the shop decides nothing.
// A return is a separate deal where the shop pays: it locks the sum, the buyer brings the goods to a shop location,
// their phone calls a meeting with the terminal, the terminal confirms the acceptance, and the shop's signature stays with the buyer.
import { unseal, type Did, type Json, type HashId, type Quote, type ProximityLink } from 'accord-core';
import { signReturn, type TaxParts } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { RETURN_PROFILE, returnPlan } from './plan.ts';

export interface Money { amount: number; currency: string }
export interface ChainRef { did: Did; url: string; chain: string }

/** Cancel an order before the shop has handed it over (or given it out). Later it has no effect: the order is on its way or with you. */
export const cancelOrder = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel');

export interface ReturnItem { sku: string; quantity: number }
/** items — what we bring back; tax — the purchase was taxed: which payout and what the sum consists of; we sign it, and the shop gets the tax back (ADR 0136). */
export type Refund = Money & { items: ReturnItem[]; tax?: { payout: number; parts: TaxParts } };
export interface ReturnOffer { quote: Quote; refund: Refund; at: Json; bring_ms: number }
/** Return quote (items — a part of the purchase, without it — everything that is left of it, ADR 0137): how much will be refunded (visible only to us and the shop), where to bring the goods and by when. */
export async function askReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, items?: ReturnItem[]): Promise<ReturnOffer> {
  const acting = agent.acting(purchase);
  const quote = await agent.deals.requestQuote(shop.did, shop.url, { return_of: purchase, ...(items ? { items } : {}), ...(acting ? { acting } : {}) } as unknown as Json);
  const t = quote.terms as { refund: unknown; at: Json; bring_ms: number; return_of: string };
  if (t.return_of !== purchase) throw new Error('the quote is for a different purchase');
  const refund = await unseal(t.refund as never, agent.keys) as unknown as Refund;
  // the shop must not ask for other goods than the person has named
  if (!Array.isArray(refund.items) || (items && (refund.items.length !== items.length || !items.every(i => refund.items.some(x => x.sku === i.sku && x.quantity === i.quantity))))) throw new Error('the quote is for other goods');
  return { quote, refund, at: t.at, bring_ms: t.bring_ms };
}

/** Arrange a return: an agreement where the shop pays; the shop itself locks the money after it is concluded. */
export async function startReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, o: ReturnOffer, chain: ChainRef): Promise<HashId> {
  const ref = `return:${o.quote.id}`, me = agent.dealKey(ref), tax = o.refund.tax, to = agent.backTo(purchase);
  if (tax && tax.parts.reduce((s, p) => s + p.share, 0) !== o.refund.amount) throw new Error('the parts of the refund do not add up to it');
  const tax_sig = tax && signReturn(agent.onBehalf.key(purchase) ?? agent.party!.keyFor(purchase), { chain: chain.chain, purchase: { escrow: purchase, payout: tax.payout }, key: me, to: to.owner, parts: tax.parts });
  const res = await agent.deals.propose({ profile: RETURN_PROFILE, roles: { buyer: agent.did, seller: shop.did }, quotes: [o.quote], urls: { [shop.did]: shop.url },
    terms: { return_of: purchase, ...(tax_sig ? { tax_sig } : {}), payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency: o.refund.currency, plan: returnPlan(o.bring_ms),
      keys: { buyer: me, seller: (o.quote.terms as { deal_key: Did }).deal_key }, pay_to: { buyer: to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the shop did not accept the return: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  return res.id;
}

/** Hand the goods back at the counter: the phone calls a meeting with the shop's terminal; its signature goes into our `handed_back` fact. */
export async function handBack(agent: Agent, id: HashId, link: ProximityLink) {
  // not before the money is there: the refund from the shop's quote is locked in the network for whoever paid for the purchase
  const offer = agent.deals.agreement(id)?.offer, q = offer?.quotes[0], to = offer && agent.backTo((offer.terms as { return_of: HashId }).return_of).owner;
  const refund = q ? await unseal((q.terms as { refund: unknown }).refund as never, agent.keys) as unknown as Money : null;
  if (!refund || !agent.party?.myLines(id).some(l => l.payout === 0 && l.state === 'locked' && l.opening!.recipient.owner === to && l.opening!.currency === refund.currency && l.opening!.cap >= refund.amount)) throw new Error('the shop has not locked the refund: do not give the goods back yet');
  const cosign = await agent.meet(id, link, { with: 'seller', role: 'buyer' }) as unknown as Json;
  return agent.deals.fact(id, 'handed_back', { cosign }, 'buyer');
}
