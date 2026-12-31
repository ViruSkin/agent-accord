// Travel at a person's agent (profile travel/v0, ADR 0112): a journey of one or several legs, even on different carriers. The agent checks
// that the stations are stations and not the carrier; the next leg depends on the arrival of the previous one, so a missed connection returns its
// fare by itself, and the agent books the next suitable trip at once.
import { verifyCredentialBundle, type Did, type HashId, type Json, type MeetingToken, type ProximityLink, type Quote, seatParts, withSeat } from 'accord-core';
import { sameJson } from 'accord-core';
import { gatherLot, type ArbiterSeat, type LotTerms, type TrustedArbiters, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, DEFAULT_FEE_CAP, travelPlan, tiersOk, compTotal, compCommit, callTopic, payoutsOf, boardingHash, type Call, type TravelQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export type ArbiterChoice = TrustedArbiters;
/** What to ask for: the carrier and the trip; max — the most the person is ready to pay for it. */
export interface Want { carrier: { did: Did; url: string }; trip: string; from: string; to: string; max: number }
export interface Checked { want: Want; quote: Quote; terms: TravelQuoteTerms; arbiter: ArbiterSeat; lot: LotTerms }

/** Quote for one leg; after — the arrival of the previous one. */
export async function quoteTrip(agent: Agent, want: Want, o: { arbiters: ArbiterChoice; after?: Call }): Promise<Checked> {
  const quote = await agent.deals.requestQuote(want.carrier.did, want.carrier.url, { trip: want.trip, ...(o.after ? { after: o.after as unknown as Json } : {}) });
  const t = quote.terms as unknown as TravelQuoteTerms, p = t.plan, dep = p.departure, arr = p.arrival;
  if (t.trip !== want.trip || dep.call.trip !== want.trip || arr.call.trip !== want.trip || dep.call.station !== want.from || arr.call.station !== want.to || dep.call.what !== 'departure' || arr.call.what !== 'arrival') throw new Error('the quote is for another trip');
  if (!Number.isSafeInteger(t.fare) || t.fare <= 0 || t.fare > want.max) throw new Error(`the fare is ${t.fare}, more than the person is ready to pay`);
  if (!tiersOk(t.tiers) || !sameJson(p.tiers, t.tiers.map(x => x.late_min)) || p.commit !== compCommit(t.currency, compTotal(t.tiers), t.salt)) throw new Error('the compensation in the plan is not the one in the quote');
  if (!(Date.parse(dep.call.at) < Date.parse(arr.call.at) && Date.parse(arr.call.at) < p.silent_at && p.cancel_until <= Date.parse(dep.call.at))) throw new Error('the times in the quote do not add up');
  // lateness is measured by the stations: each has a passport with its code and is not the carrier
  const view = (await agent.trust()).view;
  for (const s of [dep, arr]) {
    const v = verifyCredentialBundle(t.stations?.[s.call.station], s.by, view);
    if (!v.ok) throw new Error(`station ${s.call.station}: ${v.errors.join('; ')}`);
    if (v.claims.station !== s.call.station || s.by === quote.issuer) throw new Error(`${s.call.station}: this participant is not that station`);
  }
  const c = p.connection;
  if (o.after ? !c || callTopic(c.call) !== callTopic(o.after) || c.by !== dep.by || !(c.max_late_min >= 0) : c) throw new Error('the connection in the quote is not ours');
  const { seat: arbiter, terms: lot } = await gatherLot(agent.deals, PROFILE, { amount: t.fare, currency: t.currency }, o.arbiters, [t], DEFAULT_FEE_CAP);
  if (!arbiter) throw new Error('no common arbiter has a suitable fee');
  return { want, quote, terms: t, arbiter, lot };
}

export async function bookTrip(agent: Agent, c: Checked, chain: ChainRef): Promise<HashId> {
  await agent.connectChain({ url: chain.url, chain: chain.chain });
  const payer = agent.payer(), ref = `travel:${c.quote.id}`, seat = seatParts(c.arbiter), carrier = c.want.carrier;
  const terms = { carrier_url: carrier.url, ...c.lot,
    payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency: c.terms.currency, plan: withSeat(travelPlan(c.terms.plan), c.arbiter),
      keys: { passenger: agent.dealKey(ref), carrier: c.terms.deal_key, ...seat.keys }, pay_to: { passenger: payer.pay_to, carrier: c.terms.pay_to, ...seat.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { passenger: agent.did, carrier: carrier.did }, terms, quotes: [c.quote], urls: { [carrier.did]: carrier.url } });
  if (!res.ok) throw new Error(`the carrier did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await payer.fund(res.id, [{ cap: c.terms.fare, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  return res.id;
}

/** A journey: all legs are quoted and checked first, then booked; if one cannot be booked, the ones already booked are cancelled for free. */
export async function bookJourney(agent: Agent, legs: Want[], o: { chain: ChainRef; arbiters: ArbiterChoice }): Promise<HashId[]> {
  const checked: Checked[] = [], ids: HashId[] = [];
  for (const w of legs) checked.push(await quoteTrip(agent, w, { arbiters: o.arbiters, ...(checked.length ? { after: checked.at(-1)!.terms.plan.arrival.call } : {}) }));
  try { for (const c of checked) ids.push(await bookTrip(agent, c, o.chain)); }
  catch (e) { for (const id of ids) await cancelTrip(agent, id); throw e; }
  return ids;
}
export const cancelTrip = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel');
export const tripOf = (agent: Agent, id: string): TravelQuoteTerms | null => {
  const o = agent.deals.agreement(id as HashId)?.offer;
  return o?.profile === PROFILE ? o.quotes.find(q => q.issuer === o.roles.carrier)!.terms as unknown as TravelQuoteTerms : null;
};

/** At the door: the device confirms boarding only its own trip. */
export async function atDoor(agent: Agent, id: HashId, link: ProximityLink): Promise<MeetingToken | null> {
  const want = boardingHash(tripOf(agent, id)!.plan.departure.call);
  return agent.answerMeeting(link, async q => q.escrow === id && q.peerRole === 'carrier' && q.about === want);
}

/** Not let on board, or the carrier did not record the boarding: the payouts stop, the arbiter decides. */
export async function disputeTrip(agent: Agent, id: HashId, reason: string) {
  const seat = agent.arbiterSeat(id)!;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: payoutsOf(tripOf(agent, id)!.tiers.length).arbiter, cap: seat.fee.amount, to: seat.pay_to }], 'passenger');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(id, reason);
}

export type TripNotice = { id: HashId; kind: 'cancelled' | 'late' | 'arrived' | 'missed_connection' | 'rebooked' | 'not_rebooked' | 'wrong_deposit'; text: string; by?: HashId };
/**
 * Watch the trips by network events: what the stations posted, and whether the carrier put in the whole compensation. A missed
 * connection: once the fare is back, the first of the other trips that can be booked is booked (options — what the person allows).
 */
export function watchTrips(agent: Agent, tell: (n: TripNotice) => void, o: { chain: ChainRef; arbiters: ArbiterChoice; options: (missed: TravelQuoteTerms) => Want[] | Promise<Want[]> }): () => void {
  const missed = new Set<string>();
  const rebook = async (id: HashId, t: TravelQuoteTerms) => {
    await agent.party!.idle();                                       // the fare is back in the wallet
    let why = 'there are no other trips';
    for (const w of await o.options(t)) {
      try { const by = await bookTrip(agent, await quoteTrip(agent, w, { arbiters: o.arbiters }), o.chain); tell({ id, kind: 'rebooked', by, text: `booked ${w.trip} instead of ${t.trip}` }); return; } catch (e) { why = (e as Error).message; }
    }
    tell({ id, kind: 'not_rebooked', text: why });
  };
  return agent.party!.on((e: DealEvent) => {
    const id = e.escrow as HashId, t = tripOf(agent, id);
    if (!t) return;
    if (e.kind === 'line' && e.line?.funder === 'carrier' && e.line.payout >= 1 && e.line.payout <= t.tiers.length && e.line.opening?.cap !== t.tiers[e.line.payout - 1]!.amount) {
      tell({ id, kind: 'wrong_deposit', text: 'the carrier deposited a wrong compensation: the trip is cancelled' }); void cancelTrip(agent, id);
    }
    if (e.kind === 'closed' && missed.delete(id)) void rebook(id, t).catch(err => tell({ id, kind: 'not_rebooked', text: (err as Error).message }));
    if (e.kind !== 'posted') return;
    const { by, topic, values } = e.change as unknown as { by: Did; topic: string; values: { late_min?: number; cancelled?: number } }, p = t.plan;
    const is = (c?: { by: Did; call: Call }) => !!c && c.by === by && callTopic(c.call) === topic;
    if (is(p.connection)) {
      if (!values.cancelled && (values.late_min ?? 0) <= p.connection!.max_late_min) return;
      missed.add(id); tell({ id, kind: 'missed_connection', text: `${p.connection!.call.trip} came too late for ${t.trip}: the fare comes back` });
    } else if (values.cancelled) tell({ id, kind: 'cancelled', text: `${t.trip} is cancelled: the fare and the compensation come to you` });
    else if (is(p.departure)) { if (values.late_min) tell({ id, kind: 'late', text: `${t.trip} left ${values.late_min} min late` }); }
    else if (is(p.arrival)) tell({ id, kind: 'arrived', text: `${t.trip} arrived ${values.late_min} min late` });
  });
}
