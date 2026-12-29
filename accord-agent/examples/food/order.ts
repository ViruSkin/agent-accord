// A food order at the buyer's agent (profile food/v0, ADR 0038): quotes from the kitchens (the food license is checked by passport) and
// the courier, a composite order in one agreement — kitchens and courier; the payment is locked at once, one line per party.
// Atomicity comes from confirmation: if not everyone confirms by the deadline, all the money comes back (spec 04 §Composite order).
// The buyer confirms receipt of each bag by a meeting over the near channel, only for a bag of its own kitchen with its own items.
import { unseal, seal, verifyCredentialBundle, request, createEnvelope, type Did, type Json, type Quote, type HashId, type MeetingToken, type ProximityLink, seatParts, withSeat } from 'accord-core';
import { gatherLot, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, MAX_KITCHENS, FOOD_LICENSE, latePayout, arbiterPayout, DEFAULT_CLAIM_MS, DEFAULT_FEE_CAP, foodPlan, kitchenRole, kitchensIn, bagHash, committed, ev,
  type Bag, type Item, type Geo, type FoodTiming, type KitchenQuoteTerms, type KitchenPrice, type CourierQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Provider { author: Did; url?: string | null }
export interface CheckedKitchen { did: Did; url: string; quote: Quote; terms: KitchenQuoteTerms; price: KitchenPrice; name: string }
export interface CheckedCourier { did: Did; url: string; quote: Quote; terms: CourierQuoteTerms; price: Money; late_fee: Money | null }

/** A kitchen's quote: the items as requested; the total is the sum of the items; the food license is in the kitchen's passport. */
export async function quoteKitchen(agent: Agent, k: Provider, items: Item[]): Promise<CheckedKitchen> {
  if (!k.url) throw new Error("the kitchen's address is unknown");
  const quote = await agent.deals.requestQuote(k.author, k.url, { items } as unknown as Json);
  const t = quote.terms as unknown as KitchenQuoteTerms;
  const v = verifyCredentialBundle(t.credential, k.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`kitchen's passport: ${v.errors.join('; ')}`);
  if (v.claims[FOOD_LICENSE] !== true) throw new Error('the kitchen has no food license');
  const price = await unseal(t.price as never, agent.keys) as unknown as KitchenPrice;
  if (JSON.stringify(t.items) !== JSON.stringify(items.map(x => ({ code: x.code, qty: x.qty })))) throw new Error('the quote has the wrong items');
  if (price.total.amount !== price.lines.reduce((s, l) => s + l.each.amount * l.qty, 0)) throw new Error('the total does not equal the sum of the items');
  return { did: k.author, url: k.url, quote, terms: t, price, name: String(v.claims.legal_name ?? '') };
}
export async function quoteCourier(agent: Agent, c: Provider, pickups: number): Promise<CheckedCourier> {
  if (!c.url) throw new Error("the courier's address is unknown");
  const quote = await agent.deals.requestQuote(c.author, c.url, { pickups });
  const t = quote.terms as unknown as CourierQuoteTerms;
  if (t.pickups !== pickups) throw new Error("the courier's quote is not for this number of kitchens");
  const late_fee = t.late_fee ? await unseal(t.late_fee as never, agent.keys) as unknown as Money : null;
  return { did: c.author, url: c.url, quote, terms: t, price: await unseal(t.price as never, agent.keys) as unknown as Money, late_fee };
}

/**
 * Composite order: one agreement — buyer, kitchens (kitchen_1…), courier. Each kitchen's prices are seen only by it and
 * the buyer, the courier's price by the courier and the buyer, the address only by the courier. Deadlines: to confirm, to give to the courier, to deliver.
 * arbiters — whom the person trusts: if some are common to everybody, the order can be disputed (ADR 0158); otherwise it goes without an arbiter.
 */
export async function orderFood(agent: Agent, kitchens: CheckedKitchen[], courier: CheckedCourier, o: { chain: ChainRef; timing: FoodTiming; drop: Geo & { note?: string }; onBehalf?: { principal: Did; allowance: string }; arbiters?: TrustedArbiters }): Promise<HashId> {
  if (!kitchens.length || kitchens.length > MAX_KITCHENS) throw new Error(`the number of kitchens must be from 1 to ${MAX_KITCHENS}`);
  if (o.timing.promise_ms !== undefined && !courier.late_fee) throw new Error('the courier gives no late delivery discount: there is nobody to hold to the promised time');
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `food:${kitchens.map(k => k.quote.id).join('+')}`;
  const me = agent.dealKey(ref), payer = agent.payer(o.onBehalf);
  const roles: Record<string, Did> = { buyer: agent.did, courier: courier.did };
  const keys: Record<string, Did> = { buyer: me, courier: courier.terms.deal_key };
  const pay_to: Record<string, unknown> = { buyer: payer.pay_to, courier: courier.terms.pay_to };
  const kitchen_urls: Record<string, string> = {}, prices: Record<string, Json> = {};
  for (const [i, k] of kitchens.entries()) {
    const r = kitchenRole(i);
    roles[r] = k.did; keys[r] = k.terms.deal_key; pay_to[r] = k.terms.pay_to; kitchen_urls[r] = k.url;
    prices[r] = await seal(k.price as unknown as Json, [agent.did, k.did]) as unknown as Json;
  }
  const currency = courier.price.currency, all = [...kitchens.map(k => k.terms), courier.terms];
  const total = kitchens.reduce((s, k) => s + k.price.total.amount, courier.price.amount);
  const lot = o.arbiters ? await gatherLot(agent.deals, PROFILE, { amount: total, currency }, o.arbiters, all, DEFAULT_FEE_CAP) : null, seat = lot?.seat ?? null;
  const timing: FoodTiming = seat ? { ...o.timing, claim_ms: Math.min(...all.map(t => t.claim_ms ?? DEFAULT_CLAIM_MS), o.timing.claim_ms ?? Infinity) } : o.timing;
  const plan = foodPlan(kitchens.length, timing, !!seat), parts = seat ? seatParts(seat) : { keys: {}, pay_to: {} };
  const terms = {
    timing, ...(lot?.terms ?? {}), kitchen_urls, courier_url: courier.url, prices, courier_price: await seal(courier.price as unknown as Json, [agent.did, courier.did]),
    drop: await seal(o.drop as unknown as Json, [courier.did]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency, plan: seat ? withSeat(plan, seat) : plan, keys: { ...keys, ...parts.keys }, pay_to: { ...pay_to, ...parts.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles, terms, quotes: [...kitchens.map(k => k.quote), courier.quote],
    urls: Object.fromEntries([...kitchens.map(k => [k.did, k.url]), [courier.did, courier.url]]), ...payer.as(PROFILE, 'buyer') });
  if (!res.ok) throw new Error(`the order was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await payer.fund(res.id, [...kitchens.map(k => ({ cap: k.price.total.amount, to: k.terms.pay_to })), { cap: courier.price.amount, to: courier.terms.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return res.id;
}

/** Whether the order is on: all kitchens and the courier have confirmed (by network facts). */
export function isCommitted(agent: Agent, id: HashId): boolean {
  const a = agent.deals.agreement(id), facts = agent.party?.deal(id)?.facts ?? [];
  if (!a) return false;
  const need = (committed(Object.keys(a.offer.roles).filter(r => r.startsWith('kitchen_')).length) as { all: { by: string }[] }).all.map(c => c.by);
  return need.every(r => facts.some(x => x.event === 'accepted' && x.role === r));
}

/** Bags with the courier: what has been picked up (the buyer looks before the handover). */
export async function bags(agent: Agent, id: HashId): Promise<(Bag | null)[]> {
  const a = agent.deals.agreement(id)!;
  const t = a.offer.terms as { courier_url: string };
  const res = await request(agent.reach(a.offer.roles.courier!, t.courier_url, id), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.courier!, type: 'food.bags', body: { agreement: id } }), 'food.bags');
  return (res.body as unknown as { bags: (Bag | null)[] }).bags;
}
/**
 * Handover of bag k: a bag from its own kitchen, with the items ordered from it. The device confirms the meeting
 * only for this bag. null — refusal.
 */
export async function signBag(agent: Agent, id: HashId, k: number, bag: Bag, ordered: Item[], link: ProximityLink): Promise<MeetingToken | null> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  if (bag.part !== k || bag.kitchen !== a.offer.roles[kitchenRole(k)]) throw new Error('the bag is from the wrong kitchen');
  if (JSON.stringify(bag.items) !== JSON.stringify(ordered.map(x => ({ code: x.code, qty: x.qty })))) throw new Error('the bag does not contain what was ordered');
  const h = bagHash(bag);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'courier' && q.about === h);
}

// ---------- acceptance and dispute (ADR 0158) ----------

const foodOffer = (agent: Agent, id: HashId) => { const o = agent.agreementOf(id).offer; if (o.profile !== PROFILE) throw new Error('no such order'); return o; };
const handed = (agent: Agent, id: HashId, k: number) => !!agent.party?.deal(id)?.facts.some(f => f.role === 'courier' && f.event === ev('delivered', k));
async function say(agent: Agent, id: HashId, event: string, data: Record<string, Json> = {}) {
  const f = await agent.deals.fact(id, event, data);
  if (!f.ok) throw new Error(f.error ?? `the network did not accept "${event}"`);
}
/** All is well with the whole order: everybody is paid at once, without waiting for the time for objections. */
export async function acceptFood(agent: Agent, id: HashId): Promise<void> {
  const n = kitchensIn(foodOffer(agent, id).roles);
  if (!Array.from({ length: n }, (_, k) => handed(agent, id, k)).some(Boolean)) throw new Error('nothing has been handed over yet');
  await say(agent, id, 'received');
}
/**
 * The wrong dish, something missing, spoilt, or not brought at all. bags — which bags are wrong (from zero); courier — whether the courier is to blame. What is not complained
 * about is paid at once, the rest waits for the ruling; the arbiter's fee is a deposit that comes back if the person is right.
 */
export async function disputeFood(agent: Agent, id: HashId, o: { bags: number[]; courier?: boolean; reason: string; evidence?: Json }) {
  const offer = foodOffer(agent, id), seat = agent.arbiterSeat(id), n = kitchensIn(offer.roles);
  if (!seat) throw new Error('the order has no arbiter: there was none that everybody trusts');
  if (o.bags.some(k => !Number.isSafeInteger(k) || k < 0 || k >= n) || (!o.bags.length && !o.courier)) throw new Error('say which bags are wrong, or that it is the courier');
  await say(agent, id, 'disputed', { reason: o.reason });
  const fine = Array.from({ length: n }, (_, k) => k).filter(k => handed(agent, id, k) && !o.bags.includes(k));
  for (const k of fine) await say(agent, id, ev('received', k));
  if (!o.courier && Array.from({ length: n }, (_, k) => handed(agent, id, k)).some(Boolean)) await say(agent, id, 'carried');
  const d = await agent.deals.deposit(id, [{ payout: arbiterPayout(n, (offer.terms as unknown as { timing: FoodTiming }).timing), cap: seat.fee.amount, to: seat.pay_to }], 'buyer');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(id, o.reason, o.evidence ?? null);
}

// ---------- late delivery discount and tips (ADR 0045) ----------

/** Whether the courier has put up the deposit for the late delivery discount (seen from the deal line; its opening is given to us as the recipient). */
export function lateFeeLocked(agent: Agent, id: HashId, c: CheckedCourier): boolean {
  const d = agent.party?.deal(id), a = agent.deals.agreement(id);
  if (!d || !a || !c.late_fee) return false;
  const k = Object.keys(a.offer.roles).filter(r => r.startsWith('kitchen_')).length;
  return agent.party!.myLines(id).some(l => l.payout === latePayout(k) && l.opening?.cap === c.late_fee!.amount && agent.paysUs(l.opening.recipient.owner));
}

/** A tip for the courier: a transfer to their address from the order and a message saying which order it is for. Voluntary, after the handover. */
export async function tipCourier(agent: Agent, id: HashId, amount: Money) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  const t = a.offer.terms as unknown as { courier_url: string; payment: { pay_to: Record<string, CourierQuoteTerms['pay_to']> } };
  const r = await agent.party!.wallet.send(t.payment.pay_to.courier!, amount.amount, amount.currency);
  if (!r.ok) throw new Error(`the transfer failed: ${r.error}`);
  await request(agent.reach(a.offer.roles.courier!, t.courier_url, id), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.courier!, type: 'food.tip', body: { agreement: id, amount: amount as unknown as Json } }), 'food.tip');
}
