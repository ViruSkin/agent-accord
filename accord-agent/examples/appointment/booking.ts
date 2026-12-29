// Booking a master at the client's agent (profile appointment/v0, ADR 0125): free times, a quote, a booking paid through escrow, a move to
// another time, a replaced master, the meeting at the salon, a dispute.
import { createEnvelope, HttpChannel, request, seatParts, unseal, withSeat, type Did, type HashId, type Json, type ProximityLink, type Quote } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { gatherLot, type ArbiterSeat, type LotTerms, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import { DEFAULT_FEE_CAP, MT_SLOTS, PAYOUT, PROFILE, visitPlan, type PricePart, type Slot, type VisitTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Place { did: Did; url: string }
export interface CheckedVisit { salon: Place; quote: Quote; terms: VisitTerms; price: PricePart; seat: ArbiterSeat; lot: LotTerms }

/** Free times for these services. */
export async function freeSlots(agent: Agent, salon: Place, o: { services: string[]; from: Date; to: Date; master?: string }): Promise<Slot[]> {
  const res = await request(new HttpChannel(salon.url), agent.keys, createEnvelope(agent.keys, { to: salon.did, type: MT_SLOTS, body: { services: o.services, from: o.from.toISOString(), to: o.to.toISOString(), ...(o.master ? { master: o.master } : {}) } }), MT_SLOTS);
  return (res.body as unknown as { slots: Slot[] }).slots;
}
/** A quote for a time. max — what the person agrees to pay at most; instead_of — our booking to move. */
export async function quoteBooking(agent: Agent, salon: Place, o: { services: string[]; at: string; master?: string; instead_of?: HashId; max?: number; arbiters: TrustedArbiters }): Promise<CheckedVisit> {
  if (o.instead_of) salon = { ...salon, url: await agent.at(salon.did, salon.url, o.instead_of) };
  const quote = await agent.deals.requestQuote(salon.did, salon.url, { services: o.services, at: o.at, ...(o.master ? { master: o.master } : {}), ...(o.instead_of ? { instead_of: o.instead_of } : {}) });
  const t = quote.terms as unknown as VisitTerms, price = await unseal(t.price as never, agent.keys) as unknown as PricePart, cur = price.price.currency;
  if ([...t.services].sort().join() !== [...o.services].sort().join() || Date.parse(t.at) !== Date.parse(o.at) || (o.master && t.master !== o.master) || t.instead_of !== o.instead_of) throw new Error('the quote is not for what we asked');
  if (o.max !== undefined && price.price.amount > o.max) throw new Error(`the visit costs ${price.price.amount}, more than ${o.max}`);
  if (price.no_show_fee.currency !== cur || price.penalty.currency !== cur || price.no_show_fee.amount > price.price.amount || price.penalty.amount < 1) throw new Error('the no-show fee or the penalty is not acceptable');
  const { seat, terms: lot } = await gatherLot(agent.deals, PROFILE, price.price, o.arbiters, [t], DEFAULT_FEE_CAP);
  if (!seat) throw new Error('no common arbiter has a suitable fee');
  return { salon, quote, terms: t, price, seat, lot };
}
/** Book and pay into escrow. A moved booking: the old one is released once the salon has secured the new one — its money comes back. */
export async function book(agent: Agent, v: CheckedVisit, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `appointment:${v.quote.id}`, parts = seatParts(v.seat), t = v.terms;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { client: agent.did, salon: v.salon.did }, quotes: [v.quote], urls: { [v.salon.did]: v.salon.url },
    terms: { at: t.at, ...v.lot, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: v.price.price.currency, plan: withSeat(visitPlan(t.plan), v.seat),
      keys: { client: agent.dealKey(ref), salon: t.deal_key, ...parts.keys }, pay_to: { client: agent.payTo(), salon: t.pay_to, ...parts.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the salon did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  const f = await agent.deals.fund(id, [{ cap: v.price.price.amount, to: t.pay_to }, { cap: v.price.no_show_fee.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  if (t.instead_of) {
    const old = t.instead_of as HashId, released = () => (agent.party!.deal(old)?.facts ?? []).some(x => x.event === 'release' && x.role === 'salon');
    await new Promise<void>(r => { let off = () => {}; const look = () => { if (released() || agent.party!.deal(old)?.closed) { off(); r(); } }; off = agent.onDeals(look); look(); });
    const r = await agent.deals.fact(old, 'release', { moved_to: id }, 'client');
    if (!r.ok) throw new Error(`the old booking was not released: ${r.error}`);
  }
  return id;
}
/** The salon has replaced the master: tells the person, who decides whether to come or to cancel for free. */
export function onMasterReplaced(agent: Agent, fn: (id: HashId, master: string) => void) {
  return agent.onDeals(e => { const f = e.kind === 'fact' ? e.change.fact as unknown as { event: string; role: string; data: { master?: string } } : null; if (f?.event === 'replaced' && f.role === 'salon') fn(e.escrow as HashId, String(f.data.master)); });
}
/** Cancel: free before the deadline and after a replaced master, otherwise the no-show fee stays with the salon. */
export const cancelBooking = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel', {}, 'client');
/** At the salon: the device confirms the meeting only for this booking. */
export const arrive = (agent: Agent, id: HashId, link: ProximityLink) => agent.answerMeeting(link, r => r.escrow === id && r.peerRole === 'salon');
export const confirm = (agent: Agent, id: HashId) => agent.deals.fact(id, 'received', {}, 'client');
/** A dispute: the salon says the work was done and the client does not agree. */
export async function disputeBooking(agent: Agent, id: HashId, reason: string) {
  const seat = agent.arbiterSeat(id)!, f = await agent.deals.fact(id, 'disputed', { reason }, 'client');
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }], 'client');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(id, reason);
}
