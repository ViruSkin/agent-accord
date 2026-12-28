// A group tour at the tourist's agent (profile tours/v0, ADR 0088): the guide's quote for a place — the trip as in the catalog,
// the network group in the quote; a booking is a separate deal, and the money stays in it until the decision. The group outcome comes from the network: reached —
// the trip takes place and the guide is paid at the meeting on site; not reached — everything comes back by itself. Until the decision you can change your mind.
import type { Did, Json, Quote, HashId, ProximityLink } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, tourPlan, type TourQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedTrip { guide: Did; url: string; quote: Quote; terms: TourQuoteTerms }
/** Booking outcome: the group filled up (the trip takes place) or everything came back (not filled, withdrawal, cancelled by the guide). */
export type TripOutcome = { result: 'reached'; count: number } | { result: 'refunded'; reason: string };

/** A quote for a hit (tour.trip): the trip, price and thresholds as in the catalog, the dates are in order. */
export async function quoteTrip(agent: Agent, hit: Hit): Promise<CheckedTrip> {
  if (!hit.url) throw new Error("the guide's address is unknown");
  const listed = hit.record.body as unknown as { code: string; price: Money; min: number; max: number; starts_at: string };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { trip: listed.code } as unknown as Json);
  const t = quote.terms as unknown as TourQuoteTerms;
  const tr = t.trip;
  if (tr.code !== listed.code || tr.price.amount !== listed.price.amount || tr.price.currency !== listed.price.currency) throw new Error('the quote is not for this trip or not at the catalog price');
  if (tr.min !== listed.min || tr.max !== listed.max) throw new Error('the group threshold is not as in the catalog');
  if (Math.abs(tr.starts_at - Date.parse(listed.starts_at)) > 60_000) throw new Error('the start of the trip is not as in the catalog');
  if (!(Date.now() < tr.decide_at && tr.decide_at <= tr.starts_at && tr.starts_at < tr.ends_at)) throw new Error('the trip dates are out of order');
  if (!/^sha256:[0-9a-f]{64}$/.test(t.group)) throw new Error('the quote has no network group');
  return { guide: hit.author, url: hit.url, quote, terms: t };
}

/**
 * Book: an agreement and payment for the place into an own deal. outcome — the group outcome for this booking: the network's decision at the moment
 * decide_at, or an earlier refund (withdrawal before the decision, cancellation by the guide).
 */
export async function bookTrip(agent: Agent, c: CheckedTrip, o: { chain: ChainRef }): Promise<{ id: HashId; outcome: Promise<TripOutcome> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `tour:${c.quote.id}`, me = agent.dealKey(ref), t = c.terms;
  const terms = {
    trip: t.trip.code, guide_url: c.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.trip.price.currency, plan: tourPlan({ group: t.group, end_at: t.trip.ends_at }),
      keys: { tourist: me, guide: t.deal_key }, pay_to: { tourist: agent.payTo(), guide: t.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { tourist: agent.did, guide: c.guide }, terms, quotes: [c.quote], urls: { [c.guide]: c.url } });
  if (!res.ok) throw new Error(`the booking was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let cancelled = false;
  const outcome = new Promise<TripOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string; role?: string } | null)?.event === 'cancel') cancelled = true;
      if (e.kind === 'group') { off(); const n = Number(e.change.count); resolve(e.change.outcome === 'reached' ? { result: 'reached', count: n } : { result: 'refunded', reason: `the group did not fill up: ${n} of ${t.trip.min}` }); }
      else if (e.kind === 'closed' && (e.change.closure as { refunded?: boolean } | null)?.refunded) { off(); resolve({ result: 'refunded', reason: cancelled ? 'withdrawn before the decision' : 'the guide cancelled the trip' }); }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: t.trip.price.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return { id, outcome };
}

/** Change one's mind before the decision: everything comes back, the place in the group is freed. After the decision it is no longer possible. */
export const cancelBooking = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel', {}, 'tourist');
/** At the gathering place: the guide calls a meeting over the near channel (ADR 0026), the tourist's device confirms "arrived". */
export const arrive = (agent: Agent, id: HashId, link: ProximityLink) => agent.answerMeeting(link, r => r.escrow === id && r.peerRole === 'guide');
