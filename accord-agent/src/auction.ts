// Auctions at the agent (ADR 0084): the organizer and the participant are shared, from the core; the agent is their host (keys, folder, deals, network).
import { AUCTION_PROFILE, Auctioneer, Bidder, type AuctionOptions, type AuctionDealEvent, type BidOutcome, type CheckedLot, type MyBid, type Did, type HashId } from 'accord-core';
import { addressOf } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';

/**
 * Auction organizer on a person's agent (a seller on a classifieds board, etc.): the shared organizer from the core, hosted by
 * the agent; the agent itself passes it the events of its auction deals from the network subscription.
 */
export function agentAuctioneer(agent: Agent, opts: AuctionOptions): Auctioneer {
  if (!agent.party) throw new Error('the agent is not connected to the Accord Network');
  const a = new Auctioneer({
    get did() { return agent.did; }, keys: agent.keys, dir: agent.dir,
    dealKey: ref => agent.dealKey(ref), payTo: () => agent.payTo() as never, seatAddress: k => addressOf(k) as never,
    deal: id => agent.provided().deal(id as HashId), fundedAt: id => agent.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => agent.party!.fact(id, role, event, data),
    deposit: (id, role, currency, lines) => agent.party!.deposit(id, role, currency, lines as never),
    deals: () => agent.provided().deals(), view: id => agent.party?.deal(id) as never,
  }, opts);
  agent.onDeals(e => { if (a.isDeal(e.escrow)) void a.escrow(e as unknown as AuctionDealEvent); }, { replay: true });
  void a.resume().catch(err => opts.log?.(`auction: recovery: ${(err as Error).message}`));   // after an agent restart
  return a;
}

export type { LotTerms, CheckedLot, MyBid, BidOutcome } from 'accord-core';

// ---------- participant ----------

const bidders = new WeakMap<Agent, Bidder>();
const listeners: ((o: BidOutcome) => void)[] = [];
/** Bid outcomes of all agents in the process (for the person: a verified result, or errors for the arbiter). */
export const onBidOutcome = (fn: (o: BidOutcome) => void) => { listeners.push(fn); };
function bidder(agent: Agent): Bidder {
  let b = bidders.get(agent);
  if (b) return b;
  if (!agent.party) throw new Error('the agent is not connected to the Accord Network');
  const party = agent.party;
  b = new Bidder({ get did() { return agent.did; }, dir: agent.dir, keys: agent.keys, get client() { return agent.deals; },
    dealKey: ref => agent.dealKey(ref), payTo: () => agent.payTo() as never, seatAddress: k => addressOf(k) as never, dispute: (id, reason) => agent.openDispute(id, reason), bind: (ref, id) => agent.party!.bind(ref, id), on: fn => agent.onDeals(fn as never, { replay: true }),
    facts: id => agent.party?.deal(id)?.facts as never });
  b.onOutcome(o => { for (const fn of listeners) fn(o); });
  bidders.set(agent, b);
  return b;
}
export const myBid = (agent: Agent, id: HashId): MyBid | null => bidders.get(agent)?.bid(id) ?? null;
export async function quoteLot(agent: Agent, o: { organizer: Did; url: string; lot: string }): Promise<CheckedLot> {
  const quote = await agent.deals.requestQuote(o.organizer, o.url, { auction: o.lot });
  const t = quote.terms as unknown as CheckedLot['terms'];
  if (quote.profile !== AUCTION_PROFILE || t.lot?.lot !== o.lot) throw new Error('the quote is not for this lot');
  if (!(Date.parse(t.lot.closes_at) > Date.now())) throw new Error('bidding is closed');
  return { organizer: o.organizer, url: o.url, quote, terms: t };
}
/** A bid (core: bid commitment, bid deposit, reveal by a one-shot trigger). reveal: false — do not reveal. */
export async function placeBid(agent: Agent, c: CheckedLot, o: { amount: number; chain: { did: Did; url: string; chain: string }; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  return bidder(agent).place(c, o);
}
export const revealBid = (agent: Agent, id: HashId) => bidder(agent).reveal(id);
/** Dispute the auction result with the arbiter (the agent found that the result does not add up; the decision is the person's). */
export const disputeBid = (agent: Agent, id: HashId, reason: string) => bidder(agent).dispute(id, reason);
export function stopBidTimers(agent: Agent) { bidders.get(agent)?.stop(); }
export function resumeBids(agent: Agent) { if (agent.party) bidder(agent).resume(); }
