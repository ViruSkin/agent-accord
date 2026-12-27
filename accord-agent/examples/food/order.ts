// Заказ еды у агента покупателя (профиль food/v0, ADR 0038): котировки кухонь (санитарный допуск — по паспорту) и
// курьера, составной заказ одним соглашением — кухни и курьер; оплата блокируется сразу, по строке каждой стороне.
// Атомарность — подтверждением: не подтвердили все к сроку — деньги назад целиком (spec 04 §Составной заказ).
// Вручение каждого пакета покупатель подтверждает встречей по ближнему каналу — только под пакет своей кухни и своих позиций.
import { unseal, seal, verifyCredentialBundle, request, createEnvelope, HttpChannel, type Did, type Json, type Quote, type HashId, type MeetingToken, type ProximityLink } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, MAX_KITCHENS, FOOD_LICENSE, latePayout, foodPlan, kitchenRole, bagHash, committed,
  type Bag, type Item, type Geo, type FoodTiming, type KitchenQuoteTerms, type KitchenPrice, type CourierQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Provider { author: Did; url?: string | null }
export interface CheckedKitchen { did: Did; url: string; quote: Quote; terms: KitchenQuoteTerms; price: KitchenPrice; name: string }
export interface CheckedCourier { did: Did; url: string; quote: Quote; terms: CourierQuoteTerms; price: Money; late_fee: Money | null }

/** Котировка кухни: позиции те, что просили; итог — сумма позиций; санитарный допуск — в паспорте кухни. */
export async function quoteKitchen(agent: Agent, k: Provider, items: Item[]): Promise<CheckedKitchen> {
  if (!k.url) throw new Error('у кухни неизвестен адрес');
  const quote = await agent.deals.requestQuote(k.author, k.url, { items } as unknown as Json);
  const t = quote.terms as unknown as KitchenQuoteTerms;
  const v = verifyCredentialBundle(t.credential, k.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт кухни: ${v.errors.join('; ')}`);
  if (v.claims[FOOD_LICENSE] !== true) throw new Error('у кухни нет санитарного допуска');
  const price = await unseal(t.price as never, agent.keys) as unknown as KitchenPrice;
  if (JSON.stringify(t.items) !== JSON.stringify(items.map(x => ({ code: x.code, qty: x.qty })))) throw new Error('в котировке не те позиции');
  if (price.total.amount !== price.lines.reduce((s, l) => s + l.each.amount * l.qty, 0)) throw new Error('итог не равен сумме позиций');
  return { did: k.author, url: k.url, quote, terms: t, price, name: String(v.claims.legal_name ?? '') };
}
export async function quoteCourier(agent: Agent, c: Provider, pickups: number): Promise<CheckedCourier> {
  if (!c.url) throw new Error('у курьера неизвестен адрес');
  const quote = await agent.deals.requestQuote(c.author, c.url, { pickups });
  const t = quote.terms as unknown as CourierQuoteTerms;
  if (t.pickups !== pickups) throw new Error('котировка курьера — не на столько кухонь');
  const late_fee = t.late_fee ? await unseal(t.late_fee as never, agent.keys) as unknown as Money : null;
  return { did: c.author, url: c.url, quote, terms: t, price: await unseal(t.price as never, agent.keys) as unknown as Money, late_fee };
}

/**
 * Составной заказ: одно соглашение — покупатель, кухни (kitchen_1…), курьер. Цены каждой кухни видят только она и
 * покупатель, цену курьера — он и покупатель, адрес — только курьер. Сроки: подтвердить, отдать курьеру, довезти.
 */
export async function orderFood(agent: Agent, kitchens: CheckedKitchen[], courier: CheckedCourier, o: { chain: ChainRef; timing: FoodTiming; drop: Geo & { note?: string } }): Promise<HashId> {
  if (!kitchens.length || kitchens.length > MAX_KITCHENS) throw new Error(`кухонь — от 1 до ${MAX_KITCHENS}`);
  if (o.timing.promise_ms !== undefined && !courier.late_fee) throw new Error('курьер не даёт скидки за опоздание — обещанный срок не к кому применить');
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `food:${kitchens.map(k => k.quote.id).join('+')}`;
  const me = agent.dealKey(ref);
  const roles: Record<string, Did> = { buyer: agent.did, courier: courier.did };
  const keys: Record<string, Did> = { buyer: me, courier: courier.terms.deal_key };
  const pay_to: Record<string, unknown> = { buyer: agent.payTo(), courier: courier.terms.pay_to };
  const kitchen_urls: Record<string, string> = {}, prices: Record<string, Json> = {};
  for (const [i, k] of kitchens.entries()) {
    const r = kitchenRole(i);
    roles[r] = k.did; keys[r] = k.terms.deal_key; pay_to[r] = k.terms.pay_to; kitchen_urls[r] = k.url;
    prices[r] = await seal(k.price as unknown as Json, [agent.did, k.did]) as unknown as Json;
  }
  const currency = courier.price.currency;
  const terms = {
    timing: o.timing, kitchen_urls, courier_url: courier.url, prices, courier_price: await seal(courier.price as unknown as Json, [agent.did, courier.did]),
    drop: await seal(o.drop as unknown as Json, [courier.did]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency, plan: foodPlan(kitchens.length, o.timing), keys, pay_to },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles, terms, quotes: [...kitchens.map(k => k.quote), courier.quote],
    urls: Object.fromEntries([...kitchens.map(k => [k.did, k.url]), [courier.did, courier.url]]) });
  if (!res.ok) throw new Error(`заказ не принят: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [...kitchens.map(k => ({ cap: k.price.total.amount, to: k.terms.pay_to })), { cap: courier.price.amount, to: courier.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return res.id;
}

/** Состоялся ли заказ: все кухни и курьер подтвердили (по фактам сети). */
export function isCommitted(agent: Agent, id: HashId): boolean {
  const a = agent.deals.agreement(id), facts = agent.party?.deal(id)?.facts ?? [];
  if (!a) return false;
  const need = (committed(Object.keys(a.offer.roles).filter(r => r.startsWith('kitchen_')).length) as { all: { by: string }[] }).all.map(c => c.by);
  return need.every(r => facts.some(x => x.event === 'accepted' && x.role === r));
}

/** Пакеты у курьера: что забрано (покупатель смотрит перед вручением). */
export async function bags(agent: Agent, id: HashId): Promise<(Bag | null)[]> {
  const a = agent.deals.agreement(id)!;
  const t = a.offer.terms as { courier_url: string };
  const res = await request(new HttpChannel(t.courier_url), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.courier!, type: 'food.bags', body: { agreement: id } }), 'food.bags');
  return (res.body as unknown as { bags: (Bag | null)[] }).bags;
}
/**
 * Вручение пакета k: пакет от своей кухни, с позициями, которые заказаны у неё. Устройство подтверждает встречу
 * только под этот пакет. null — отказ.
 */
export async function signBag(agent: Agent, id: HashId, k: number, bag: Bag, ordered: Item[], link: ProximityLink): Promise<MeetingToken | null> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  if (bag.part !== k || bag.kitchen !== a.offer.roles[kitchenRole(k)]) throw new Error('пакет не той кухни');
  if (JSON.stringify(bag.items) !== JSON.stringify(ordered.map(x => ({ code: x.code, qty: x.qty })))) throw new Error('в пакете не то, что заказано');
  const h = bagHash(bag);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'courier' && q.about === h);
}

// ---------- скидка за опоздание и чаевые (ADR 0045) ----------

/** Внёс ли курьер залог скидки за опоздание (видно по строке сделки, открытие — нам как получателю). */
export function lateFeeLocked(agent: Agent, id: HashId, c: CheckedCourier): boolean {
  const d = agent.party?.deal(id), a = agent.deals.agreement(id);
  if (!d || !a || !c.late_fee) return false;
  const k = Object.keys(a.offer.roles).filter(r => r.startsWith('kitchen_')).length;
  return d.lines.some(l => l?.payout === latePayout(k) && l.opening?.cap === c.late_fee!.amount && l.opening.recipient.owner === agent.payTo().owner);
}

/** Чаевые курьеру: перевод на его адрес из заказа и сообщение, за какой заказ. Добровольно, после вручения. */
export async function tipCourier(agent: Agent, id: HashId, amount: Money) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  const t = a.offer.terms as unknown as { courier_url: string; payment: { pay_to: Record<string, CourierQuoteTerms['pay_to']> } };
  const r = await agent.party!.wallet.send(t.payment.pay_to.courier!, amount.amount, amount.currency);
  if (!r.ok) throw new Error(`перевод не прошёл: ${r.error}`);
  await request(new HttpChannel(t.courier_url), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.courier!, type: 'food.tip', body: { agreement: id, amount: amount as unknown as Json } }), 'food.tip');
}
