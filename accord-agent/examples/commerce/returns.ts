// Order cancellation and purchase return at the buyer's agent (commerce/v1, commerce/return/v1).
// Cancellation is a `cancel` fact before the order is handed over: the network refunds the money, the shop decides nothing.
// A return is a separate deal where the shop pays: it locks the sum, the buyer brings the goods to a shop location,
// their phone calls a meeting with the terminal, the terminal confirms the acceptance, and the shop's signature stays with the buyer.
import { distanceM, seal, seatParts, unseal, withSeat, type Did, type Json, type HashId, type Quote, type ProximityLink } from 'accord-core';
import { gatherLot, signReturn, type ArbiterRules, type PlanPublic, type TaxParts, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { DEFAULT_FEE_CAP } from './buy.ts';
import { RETURN_PROFILE, RETURN_COURIER_PROFILE, EXCHANGE_PROFILE, courierReturnPlan, exchangePlan, returnPlan, type CourierReturnRules } from './plan.ts';

export interface Money { amount: number; currency: string }
export interface ChainRef { did: Did; url: string; chain: string }

/** Cancel an order before the shop has handed it over (or given it out). Later it has no effect: the order is on its way or with you. */
export const cancelOrder = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel');

export interface ReturnItem { sku: string; quantity: number }
/** items — what we bring back; tax — the purchase was taxed: which payout and what the sum consists of; we sign it, and the shop gets the tax back (ADR 0136). */
export type Refund = Money & { items: ReturnItem[]; tax?: { payout: number; parts: TaxParts };
  /** An exchange: what we get instead, item by item; the sum is then only the shop's pledge (ADR 0159). */ swap?: (ReturnItem & { title: string })[] };
export interface ReturnOffer { quote: Quote; refund: Refund; at: Json; bring_ms: number }
/** Another variant of the same goods at the same price. */
export interface ExchangeItem extends ReturnItem { for: string }
/** A return by courier: the shop pays for the carriage; the arbiter is one of those common to all three. */
export interface CourierReturn extends ReturnOffer { rules: CourierReturnRules; carrier: { did: Did; url: string; quote: Quote; price: Money }; lot: Awaited<ReturnType<typeof gatherLot>>; from: Geo }
interface Geo { lat_e6: number; lon_e6: number }
/** Return quote (items — a part of the purchase, without it — everything that is left of it, ADR 0137): how much will be refunded (visible only to us and the shop), where to bring the goods and by when. */
export async function askReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, items?: ReturnItem[] | ExchangeItem[], by?: 'courier'): Promise<ReturnOffer> {
  const acting = agent.acting(purchase);
  const quote = await agent.deals.requestQuote(shop.did, shop.url, { return_of: purchase, ...(items ? { items } : {}), ...(by ? { by } : {}), ...(acting ? { acting } : {}) } as unknown as Json);
  const t = quote.terms as { refund: unknown; at: Json; bring_ms: number; return_of: string };
  if (t.return_of !== purchase) throw new Error('the quote is for a different purchase');
  const refund = await unseal(t.refund as never, agent.keys) as unknown as Refund;
  // the shop must not ask for other goods than the person has named
  if (!Array.isArray(refund.items) || (items && (refund.items.length !== items.length || !items.every(i => refund.items.some(x => x.sku === i.sku && x.quantity === i.quantity))))) throw new Error('the quote is for other goods');
  const other = items?.map(i => (i as Partial<ExchangeItem>).for);
  if (other?.some(x => x !== undefined) ? !other.every((sku, k) => refund.swap?.[k]?.sku === sku && refund.swap![k]!.quantity === items![k]!.quantity) : refund.swap) throw new Error('the shop offers other goods instead');
  return { quote, refund, at: t.at, bring_ms: t.bring_ms };
}

/**
 * A return without going anywhere (ADR 0159): the shop's terms, then the carriers that take this parcel from us to the shop; the cheapest one, within what the shop pays for.
 */
export async function askCourierReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, o: { from: Geo; arbiters: TrustedArbiters; items?: ReturnItem[]; schema?: string }): Promise<CourierReturn> {
  const r = await askReturn(agent, shop, purchase, o.items, 'courier'), t = r.quote.terms as unknown as { courier: CourierReturnRules; parcel: Json } & ArbiterRules, to = (r.at as unknown as { geo: Geo }).geo;
  const { hits } = await agent.searchEverywhere({ schema: o.schema ?? 'goods', type: 'commerce.carrier', near: { ...o.from, radius_m: 50_000 } }), found: CourierReturn['carrier'][] = [], refused: string[] = [];
  for (const c of hits) {
    const z = (c.record.body as unknown as { zone: { center: Geo; radius_m: number } }).zone;
    if (!c.url || distanceM(z.center, o.from) > z.radius_m) continue;
    try {
      const quote = await agent.deals.requestQuote(c.author, c.url, { from: o.from, to, parcel: t.parcel, to_shop: true } as unknown as Json);
      const { price } = await unseal((quote.terms as { price: unknown }).price as never, agent.keys) as unknown as { price: Money };
      if (price.currency !== r.refund.currency || price.amount > t.courier.max) refused.push('dearer than the shop pays for'); else found.push({ did: c.author, url: c.url, quote, price });
    } catch (e) { refused.push((e as Error).message); }
  }
  const carrier = found.sort((a, b) => a.price.amount - b.price.amount)[0];
  if (!carrier) throw new Error(`no carrier takes it to the shop${refused.length ? `: ${refused.join('; ')}` : ''}. Bring the goods to the counter`);
  const lot = await gatherLot(agent.deals, RETURN_COURIER_PROFILE, { amount: r.refund.amount + carrier.price.amount, currency: r.refund.currency }, o.arbiters, [t, carrier.quote.terms as ArbiterRules], DEFAULT_FEE_CAP);
  if (!lot.seat) throw new Error('there is no arbiter common to the shop, the carrier and the person: bring the goods to the counter');
  return { ...r, rules: t.courier, carrier, lot, from: o.from };
}

/** Arrange a return: an agreement where the shop pays; the shop itself locks the money after it is concluded. */
export async function startReturn(agent: Agent, shop: { did: Did; url: string }, purchase: HashId, o: ReturnOffer | (CourierReturn & { address: Json }), chain: ChainRef): Promise<HashId> {
  const ref = `return:${o.quote.id}`, me = agent.dealKey(ref), tax = o.refund.tax, to = agent.backTo(purchase);
  if (tax && tax.parts.reduce((s, p) => s + p.share, 0) !== o.refund.amount) throw new Error('the parts of the refund do not add up to it');
  const tax_sig = tax && signReturn(agent.onBehalf.key(purchase) ?? agent.party!.keyFor(purchase), { chain: chain.chain, purchase: { escrow: purchase, payout: tax.payout }, key: me, to: to.owner, parts: tax.parts });
  const c = 'carrier' in o ? o : null, ct = c?.carrier.quote.terms as { deal_key: Did; pay_to: Json; service: Json; eta_hours: Json } | undefined, seat = c ? seatParts(c.lot.seat) : { keys: {}, pay_to: {} };
  const give_ms = (o.quote.terms as { give_ms?: number }).give_ms;
  const plan: PlanPublic = c ? withSeat(courierReturnPlan(c.rules), c.lot.seat) : o.refund.swap ? exchangePlan({ bring_ms: o.bring_ms, give_ms: give_ms! }) : returnPlan(o.bring_ms);
  const res = await agent.deals.propose({ profile: c ? RETURN_COURIER_PROFILE : o.refund.swap ? EXCHANGE_PROFILE : RETURN_PROFILE, roles: { buyer: agent.did, seller: shop.did, ...(c ? { carrier: c.carrier.did } : {}) },
    quotes: [o.quote, ...(c ? [c.carrier.quote] : [])], urls: { [shop.did]: shop.url, ...(c ? { [c.carrier.did]: c.carrier.url } : {}) },
    terms: { return_of: purchase, ...(tax_sig ? { tax_sig } : {}),
      // the shop pays the carrier, so it sees the price; where the person lives only the carrier sees
      ...(c ? { seller_quote: o.quote.id, carrier_quote: c.carrier.quote.id, ...c.lot.terms, address: await seal(c.address, [c.carrier.did]),
        delivery: { from: { geo: c.from }, to_zone: (o.at as unknown as { geo: Geo }).geo, service: ct!.service, eta_hours: ct!.eta_hours, price: await seal({ price: c.carrier.price } as unknown as Json, [agent.did, shop.did, c.carrier.did]) } } : {}),
      payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency: o.refund.currency, plan,
        keys: { buyer: me, seller: (o.quote.terms as { deal_key: Did }).deal_key, ...(ct ? { carrier: ct.deal_key } : {}), ...seat.keys }, pay_to: { buyer: to, ...(ct ? { carrier: ct.pay_to } : {}), ...seat.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the shop did not accept the return: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  return res.id;
}

/** Hand the goods back at the counter, or to the courier: the phone calls a meeting with the terminal; its signature goes into our `handed_back` fact. */
export async function handBack(agent: Agent, id: HashId, link: ProximityLink) {
  // not before the money is there: the refund from the shop's quote is locked in the network for whoever paid for the purchase
  const offer = agent.deals.agreement(id)?.offer, q = offer?.quotes.find(x => x.issuer === offer.roles.seller), to = offer && agent.backTo((offer.terms as { return_of: HashId }).return_of).owner;
  const refund = q ? await unseal((q.terms as { refund: unknown }).refund as never, agent.keys) as unknown as Money : null;
  if (!refund || !agent.party?.myLines(id).some(l => l.payout === 0 && l.state === 'locked' && l.opening!.recipient.owner === to && l.opening!.currency === refund.currency && l.opening!.cap >= refund.amount)) throw new Error('the shop has not locked the refund: do not give the goods back yet');
  const cosign = await agent.meet(id, link, { with: offer!.roles.carrier ? 'carrier' : 'seller', role: 'buyer' }) as unknown as Json;
  return agent.deals.fact(id, 'handed_back', { cosign }, 'buyer');
}
/** An exchange: the other goods are in our hands — the phone signs it, and the shop's pledge goes back. got — the person has looked at them. */
export const takeExchange = (agent: Agent, id: HashId, link: ProximityLink, got: () => boolean | Promise<boolean> = () => true) =>
  agent.answerMeeting(link, async q => q.escrow === id && q.peerRole === 'seller' && await got());
