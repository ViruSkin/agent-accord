// Отмена заказа и возврат купленного у агента покупателя (commerce/v1, commerce/return/v1).
// Отмена — факт `cancel` до передачи заказа: деньги возвращает сеть, магазин ничего не решает.
// Возврат — отдельная сделка, где платит магазин: он блокирует сумму, покупатель приносит товар в точку магазина,
// его телефон вызывает встречу с терминалом, терминал подтверждает приём, и подпись магазина остаётся у покупателя.
import { unseal, type Did, type Json, type HashId, type Quote, type ProximityLink } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { RETURN_PROFILE, returnPlan } from './plan.ts';

export interface Money { amount: number; currency: string }
export interface ChainRef { did: Did; url: string; chain: string }

/** Отменить заказ, пока магазин его не передал (не выдал). Позже — не действует: заказ уже в пути или у вас. */
export const cancelOrder = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel');

export interface ReturnOffer { quote: Quote; refund: Money; at: Json; bring_ms: number }
/** Котировка возврата: сколько вернут (видно только нам и магазину), куда принести и к какому сроку. */
export async function askReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId): Promise<ReturnOffer> {
  const quote = await agent.deals.requestQuote(shop.did, shop.url, { return_of: purchase });
  const t = quote.terms as { refund: unknown; at: Json; bring_ms: number; return_of: string };
  if (t.return_of !== purchase) throw new Error('котировка не по той покупке');
  return { quote, refund: await unseal(t.refund as never, agent.keys) as unknown as Money, at: t.at, bring_ms: t.bring_ms };
}

/** Оформить возврат: соглашение, где платит магазин; деньги блокирует он сам после заключения. */
export async function startReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, o: ReturnOffer, chain: ChainRef): Promise<HashId> {
  const ref = `return:${o.quote.id}`, me = agent.dealKey(ref);
  const res = await agent.deals.propose({ profile: RETURN_PROFILE, roles: { buyer: agent.did, seller: shop.did }, quotes: [o.quote], urls: { [shop.did]: shop.url },
    terms: { return_of: purchase, payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency: o.refund.currency, plan: returnPlan(o.bring_ms),
      keys: { buyer: me, seller: (o.quote.terms as { deal_key: Did }).deal_key }, pay_to: { buyer: agent.payTo() } } } as unknown as Json });
  if (!res.ok) throw new Error(`магазин не принял возврат: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  return res.id;
}

/** Сдать товар у прилавка: телефон вызывает встречу с терминалом магазина; его подпись — в наш факт `handed_back`. */
export async function handBack(agent: Agent, id: HashId, link: ProximityLink) {
  const cosign = await agent.meet(id, link, { with: 'seller', role: 'buyer' }) as unknown as Json;
  return agent.deals.fact(id, 'handed_back', { cosign }, 'buyer');
}
