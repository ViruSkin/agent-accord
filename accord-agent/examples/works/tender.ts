// A reverse auction by a client ordering works (ADR 0084, works — ADR 0036): the person announces what needs to be done, with a price ceiling;
// contractors make sealed bids — the price of the whole work — with a bid deposit; the lowest revealed bid wins.
// Only the winner gives an estimate on the result, and only at its bid; the order is an ordinary contract by stages. If the winner does not take
// the work in time, its bid deposit goes to the client; if it does, the deposit comes back.
import { hashId, AUCTION_PROFILE, AccordError, type Auctioneer, type Did, type Json, type DealBehavior } from 'accord-core';
import type { Agent } from '../../src/index.ts';
import { agentAuctioneer } from '../../src/auction.ts';
import type { Trade, TenderAbout } from './profile.ts';

const organizers = new WeakMap<Agent, Auctioneer>();
/** The person's tender organizer: shared, from the core; the arbiters are the person's trusted ones. */
export function tenderOrganizer(agent: Agent, o: { chains: Did[]; arbiters: Did[] }): Auctioneer {
  let a = organizers.get(agent);
  if (!a) { a = agentAuctioneer(agent, { chains: o.chains, arbiters: o.arbiters }); organizers.set(agent, a); }
  return a;
}
/** Agent behaviour for bids: a quote for the lot and acceptance of a participant's deal (attached to the agent's server). */
export function tenderBehavior(agent: Agent, o: { chains: Did[]; arbiters: Did[] }): DealBehavior<unknown> {
  const a = tenderOrganizer(agent, o);
  return {
    quote: async req => { if (!a.isQuote(req)) throw new AccordError('not_found', 'the person has only tenders'); return a.quote(req); },
    accept: async (offer, ctx) => { if (offer.profile !== AUCTION_PROFILE) throw new AccordError('forbidden', 'the person accepts only tender bids'); return a.accept(offer, ctx); },
  };
}
/** Announce a tender: what to do, the price ceiling, the bid deposit, the deadlines. The lot is a digest of the work and the time. */
export function openTender(agent: Agent, o: { chains: Did[]; arbiters: Did[]; trade: Trade; job: string; currency: string; max_price: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number }): string {
  const about: TenderAbout = { trade: o.trade, job: o.job };
  const lot = `works:${hashId({ ...about, at: Date.now() } as unknown as Json).slice(7, 23)}`;
  tenderOrganizer(agent, o).open({ lot, currency: o.currency, min_price: 1, max_price: o.max_price, reverse: true, deposit: o.deposit,
    closes_at: new Date(Date.now() + o.close_ms).toISOString(), reveal_ms: o.reveal_ms, pay_ms: o.pay_ms, about: about as unknown as Json });
  return lot;
}
/** The winner of the tender (after the result): the contractor and its price. */
export function tenderWinner(agent: Agent, lot: string): { contractor: Did; price: number } | null {
  const w = organizers.get(agent)?.winner(lot);
  return w ? { contractor: w.bidder, price: w.price } : null;
}
/** The work was taken (the contract is concluded and paid): the winner's bid deposit goes back to it. */
export async function settleTender(agent: Agent, lot: string) { await organizers.get(agent)?.settle(lot); }
